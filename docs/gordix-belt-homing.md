# GORDIX firmware: belts, homing and power loss

This note explains how the GORDIX firmware tracks belt length. It also
explains what happens after an e-stop. It was recovered by disassembling
`d105.ino.bin` (motion board, ESP32) and `t113.ino.bin` (UI board, ESP32-S3).
The method and tools are the same as in [gordix-firmware-limits.md](gordix-firmware-limits.md).

## Summary

- The belts are **not driven by steppers**. They are 8 DC gear motors,
  each with a quadrature encoder (4 corners × upper and lower belt).
  Only Z uses a step/dir stepper, and Z has a limit switch.
- Each belt's length is **relative**. It is the encoder count since the last
  belt homing, times 0.0202 mm per count. Nothing stores it. The encoders are
  zeroed at every boot.
- "Home" for a belt is **wherever it stops moving** while being reeled in.
  There is no belt limit switch and no tension or current sensing.
- The firmware has **no crash or fault handling** during motion.
  It has no following-error limit, no stall detection and no position saved
  to flash. It has one guard: a belt measured longer than 2820 mm is pulled
  in at 10 % duty.

After an e-stop the firmware wakes up believing every belt has length 0.
The next homing then pulls the belts in until they stall. If the belts are
still hooked to the table, they stall when they are tight, and that tight
position becomes the new "zero". This matches what you see: tight belts,
and a machine that cannot find home until the belts are unhooked, retracted
and deployed again.

Confidence: **high** for the hardware model, the boot zeroing and the homing
algorithm. **Medium** for which UI step sends the power-up homing command,
and for the exact UI flow around it.

## Hardware model (d105)

| Item | Evidence |
|------|----------|
| 8 belt motors, signed PWM duty, clamped to ±0.8 | `set_motor(ch, duty)` at `d105:0x400d30a0`, clamp constant `0.8`, duty × 1024 written to `0x3ffc1d78[ch]` |
| 8 quadrature encoders on the ESP32 pulse counter | init loop at `d105:0x400d25b4`: for each of 8 encoders, attach pins, filter, then `clearCount()` (`0x400d4d14`) |
| Encoder pins (A/B) | A = 33, 25, 18, 19, 21, 36, 35, 39; B = 32, 26, 4, 23, 22, 37, 34, 38 |
| Motor driver enable | GPIO 27 (set high by `CON`, `BH`, `BO`, `BI`; set low by stop) |
| Z axis | step/dir on GPIO 14/13; limit switch on GPIO 15 ("Z Limit Switch touched", "Set Z = 0.0") |

Even channels (0, 2, 4, 6) and odd channels (1, 3, 5, 7) form two groups,
which the UI calls the lower and upper belts.

## The 10 ms control loop (d105)

The fast ticker (`d105:0x400d3c0a` onward) runs every 10 ms. For each belt:

```c
count[ch]  = encoder[ch].getCount();                 // 0x400d4ce0
len[ch]    = count[ch] * (ch & 1 ? -0.0202 : 0.0202); // mm, 0x3ffc1a54
speed[ch]  = (len[ch] - prev_len[ch]) / dt;          // 0x3ffc1a14
prev_len[ch] = len[ch];
if (len[ch] > 2820.0) set_motor(ch, -0.1);           // only length guard
```

Key instructions:

```
0x400d3c3c  call8 encoder_getCount
0x400d3c5a  l32r  a8, =0x3ca57eb5      ; +0.0202 mm/count (odd: -0.0202)
0x400d3c6e  ssi   f0, a8, 0            ; len[ch]
0x400d3c74  sub.s f1, f0, f1           ; len - prev_len
0x400d3c88  l32r  a8, =0x45304000      ; 2820.0
0x400d3c96  olt.s b0, f1, f0           ; len > 2820 ?
0x400d3ca2  call8 set_motor            ; -0.1
```

When control is on (`CON N1` / `CON N2`), each belt is driven toward a target
length computed from the tool position (`0x3ffc1a74[ch]`):

```c
err  = target[ch] - len[ch];
duty = Kp * err;               // Kp default 0.37 (0x3ffbdba4)
if (|err| < 0.05) duty = 0;    // dead band
set_motor(ch, duty);
done = (sum of |err| over belts < 80.0);
```

So the loop is closed on **spool rotation**, measured from an arbitrary zero.
It is open-loop with respect to the real belt length and the tool position.

## Belt homing (`BH`, d105 `0x400d3344`)

`BH N1` homes the odd belts, `BH N2` the even belts, and `BH N3` the even
belts and then the odd belts. `BH N4` homes all 8 and then cycles the
targets between 2800 and 2600 mm five times. `BH N6` and `BH N7` add 100 mm
to one group ("+10 cm").

The algorithm, per selected belt:

```c
set_motor(all, +0.3); delay(400);   // pay out a little
set_motor(all,  0.0); delay(200);
set_motor(all, -0.3); delay(200);   // start reeling in

until every selected belt is homed:
  for each belt not yet homed:
    if (speed[ch] > -0.01) {        // not moving inward any more = "stalled"
      set_motor(ch, -0.1); delay(300);
      encoder[ch].clearCount();     // <-- this position becomes length 0
      mark homed;
    } else if (len[ch] < 300.0) {   // believed to be near home: creep
      set_motor(ch, 0); delay(50);
      set_motor(ch, +0.3); delay(300);
      set_motor(ch, 0); delay(50);
      set_motor(ch, -0.1); delay(600);
    } else {
      set_motor(ch, -0.5);          // far from home: pull hard
    }
```

Key instructions:

```
0x400d337f  l32r a11, =0x3e99999a      ; +0.3
0x400d33b2  l32r a11, =0xbe99999a      ; -0.3
0x400d33c8  l32r a8,  =0x3ffc1a14      ; speed[]
0x400d33da  l32r a12/a13, = -0.01      ; stall threshold
0x400d33ee  l32r a11, =0xbdcccccd      ; -0.1 hold
0x400d340a  call8 encoder_clearCount   ; zero the belt
0x400d35cd  l32r a8,  =0x3ffc1a54      ; len[]
0x400d35d5  l32r a8,  =0x43960000      ; 300.0
0x400d3619  l32r a11, =0xbf000000      ; -0.5
```

There is no timeout, no limit switch and no tension check.
"Stalled" means only "the encoder stopped counting inward".

## What happens at power-up

1. **d105 boot:** the encoder init loop calls `clearCount()` on all 8 encoders.
   Every belt now reads `len = 0`, whatever its real length.
   d105 contains no NVS, `Preferences` or file writes, so nothing restores it.
2. **t113 start step:** the handler at `t113:0x42007e94` shows "Initializing"
   (UI text 49), flushes the UART and sends **`BH N3`** (home all belts), then
   `ZMOVE N2` (home Z). It runs when a specific on-screen button is pressed
   (`t113:0x42008195`). I believe this is the start button after power-up,
   but I did not confirm which screen it is on.
3. **Homing with wrong lengths:** every belt starts at `len = 0`, which is
   below 300. So the firmware believes every belt is already near home and
   uses the gentle creep: it pays out at +0.3 and reels in at only −0.1.

## Why the belts get tight and home is lost after an e-stop

The design assumes the machine is powered off only after WITHDRAW, with the
belts fully reeled in. Then `len = 0` at boot is correct. An e-stop breaks
that assumption, and the homing makes it worse:

- **Belts still hooked to the table.** The −0.3 pull tightens each belt
  against the table and the opposite belts. Once a belt can no longer move,
  its speed reads 0. The firmware calls that "home", holds it at −0.1 and
  zeroes the encoder. The belts are left tight, and the zero is roughly 1 m
  from the true zero.
- **Belts unhooked but extended.** The firmware thinks the belts are within
  300 mm of home. It creeps with a weak −0.1 pull between +0.3 kicks. The
  belt can stop early from friction and be declared home in the wrong place,
  or it can barely make progress.
- **After a false home** every target length is computed from the wrong zero.
  The PID then drives each belt to a length that is wrong by the same offset.
  Nothing in the loop detects this, because only the encoder count is checked.

Your recovery procedure fixes this, because it re-creates the real zero:
loosen the belts, unhook them, retract them fully so that the stall happens
at the real end stop, then deploy again.

## What the firmware does not do

- It does not save belt lengths or position to flash, before or after a stop.
- It does not detect a crash: no following-error limit, no stall or
  over-current check, and no timeout during moves.
  The "!!!!" message only warns when the 10 ms loop runs late.
- It does not check tension. "Home" is any position where the motor stops.
- It has no belt limit switches. Only Z has one.
- The soft stop (`STOPPING`, `d105:0x400d367c`) disables the driver and sets
  every duty to 0. It keeps the encoder counts, so a soft stop without a power
  cycle does not lose position. The e-stop cuts power, so it does.

## Practical guidance

1. **After an e-stop, unhook every belt before the first homing.**
   Then let it retract fully so it stalls at the real end stop.
   This is the only way the firmware can find the true zero.
2. **Prefer the soft stop** (the UI stop, which sends `STOPPING`) when there is
   no danger. It keeps the encoder counts, so the machine stays referenced.
3. **Do not trust position after any power loss** until the belts have been
   retracted fully while free and deployed again.

## Not verified

- Which screen holds the button that sends `BH N3` at start-up.
- What the "ROTATE knob to Tighten belts" step sends to d105.
- How the kinematics turn X/Y into the 8 target lengths (the code at
  `d105:0x400d3f1a`, which applies the `COEF A` factors, default 1.01).
- The units of `speed[]`. The stall threshold is −0.01 in the same units.
