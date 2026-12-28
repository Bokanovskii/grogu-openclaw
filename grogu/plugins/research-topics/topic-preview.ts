export function topicPreview(value: string, bytes: number, keepLayout = false) {
  const text = (keepLayout ? value : value.replace(/\s+/gu, " ")).trim();
  if (Buffer.byteLength(JSON.stringify(text)) <= bytes + 2) {
    return text;
  }
  let head = "";
  let remaining = bytes - 3;
  for (const char of text) {
    remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (remaining < 0) {
      break;
    }
    head += char;
  }
  return `${head.trimEnd()}…`;
}
