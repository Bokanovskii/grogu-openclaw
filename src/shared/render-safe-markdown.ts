import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true });
markdown.validateLink = (value) => {
  const url = URL.parse(value);
  return Boolean(
    url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password,
  );
};
// Images in reader pages must not contact third parties or load authenticated media.
markdown.renderer.rules.image = () => '<span class="omitted">[Image omitted]</span>';
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index]?.attrSet("rel", "noreferrer noopener nofollow");
  return renderer.renderToken(tokens, index, options);
};

export function renderSafeMarkdown(text: string): string {
  return markdown.render(text);
}
