// Reads Grok's avatar picker on a bot page: each shape's SVG mark, each
// color swatch and the eye color. Opens the bot's details and the avatar
// editor if needed, reads, then presses Escape. It never clicks a shape or
// color, so the bot's avatar is not changed.
// Returns { shapes: { name: { view_box, transform, head, eyes } },
//           colors: { name: css color }, eye: css color } or { error }.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (find, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const el = find(); if (el) return el; await sleep(150); }
    return null;
  };
  const shapesGroup = () => document.querySelector('[role=radiogroup][aria-label="Avatar shape"]');
  const colorsGroup = () => document.querySelector('[role=radiogroup][aria-label="Avatar color"]');
  let opened = [];
  if (!shapesGroup()) {
    let edit = document.querySelector('button[aria-label="Edit bot avatar"]');
    if (!edit) {
      const details = await waitFor(() => document.querySelector('button[aria-label$=" details"]'), 30000);
      if (!details) return { error: "no details button" };
      details.click(); opened.push("details");
      edit = await waitFor(() => document.querySelector('button[aria-label="Edit bot avatar"]'), 15000);
    }
    if (!edit) return { error: "no avatar editor" };
    edit.click(); opened.push("editor");
  }
  if (!(await waitFor(() => shapesGroup() && colorsGroup(), 15000))) return { error: "no picker" };
  await sleep(300);
  const shapes = {};
  let eye = null;
  for (const radio of shapesGroup().querySelectorAll('[role=radio]')) {
    const name = (radio.getAttribute('aria-label') || '').trim().toLowerCase();
    const svg = radio.querySelector('svg.grok-bot-mark');
    const head = svg && svg.querySelector('path.grok-bot-mark__head');
    if (!name || !head) continue;
    const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    const group = head.closest('g');
    const eyes = [...svg.querySelectorAll('path.grok-bot-mark__eye')];
    if (eyes[0] && !eye) eye = getComputedStyle(eyes[0]).fill;
    shapes[name] = {
      view_box: vb.length === 4 && vb.every(Number.isFinite) ? vb : [0, 0, 0, 0],
      transform: group && svg.contains(group) ? group.getAttribute('transform') : null,
      head: head.getAttribute('d'),
      eyes: eyes.map((e) => e.getAttribute('d')),
    };
  }
  const colors = {};
  for (const radio of colorsGroup().querySelectorAll('[role=radio]')) {
    const name = (radio.getAttribute('aria-label') || '').trim().toLowerCase();
    const swatch = radio.querySelector('span') || radio;
    const bg = getComputedStyle(swatch).backgroundColor;
    if (name && bg && !bg.startsWith('rgba(0, 0, 0, 0)')) colors[name] = bg;
  }
  for (let i = 0; i < opened.length + 1; i++) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(200);
  }
  return { shapes, colors, eye };
})()
