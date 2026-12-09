export function noticeText(text) {
  return String(text).replace(/Error invoking remote method '[^']+':\s*(?:Error:\s*)?/g, '').trim();
}

export function createNotice(element) {
  let timer;
  return (text, isError = false, transient = false) => {
    clearTimeout(timer);
    element.textContent = noticeText(text);
    element.classList.toggle('error', isError);
    element.classList.toggle('canvas-hint', transient);
    element.classList.toggle('hidden', !element.textContent);
    if (element.textContent) timer = setTimeout(() => element.classList.add('hidden'), isError ? 4500 : 2600);
  };
}
