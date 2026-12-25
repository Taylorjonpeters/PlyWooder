/** The right-click menu on a part of a sheet drawing: a single action, at the pointer. */
export function openPartMenu(x: number, y: number, label: string, run: () => void) {
  document.getElementById('partMenu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'partMenu';
  menu.className = 'partMenu';
  menu.setAttribute('role', 'menu');
  const item = document.createElement('button');
  item.type = 'button';
  item.setAttribute('role', 'menuitem');
  item.textContent = label;
  menu.appendChild(item);
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  const back = document.activeElement as HTMLElement | null;
  const close = () => {
    menu.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    document.removeEventListener('scroll', close, true);
  };
  const outside = (e: Event) => { if (!menu.contains(e.target as Node)) close(); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
    close();
    back?.focus?.({ preventScroll: true });
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', close);
  document.addEventListener('scroll', close, true);
  item.addEventListener('click', () => { close(); run(); });
  item.focus({ preventScroll: true });
}
