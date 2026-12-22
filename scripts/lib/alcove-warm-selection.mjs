export function catalogSelection(model, previous) {
  if (!model) {
    return undefined;
  }
  const levels = model.thinking?.levels ?? [];
  const sizes = model.contextSizes?.options ?? [];
  const defaultThinking = levels.includes(model.thinking?.default)
    ? model.thinking.default
    : undefined;
  const defaultSize = sizes.includes(model.contextSizes?.default)
    ? model.contextSizes.default
    : undefined;
  const different = (items, preferred, old) =>
    preferred !== undefined && preferred !== old ? preferred : items.find((item) => item !== old);
  const nativeLevels = (model.thinking?.nativeChoices ?? [])
    .map(({ level }) => level)
    .filter((level) => levels.includes(level));
  const thinking = previous
    ? different([...nativeLevels, ...levels], defaultThinking, previous.thinking)
    : defaultThinking;
  const contextSize = previous ? different(sizes, defaultSize, previous.contextSize) : defaultSize;
  if (
    previous &&
    (model.id === previous.model ||
      thinking === previous.thinking ||
      contextSize === previous.contextSize ||
      (levels.length > 0 && thinking === undefined) ||
      (sizes.length > 0 && contextSize === undefined))
  ) {
    return undefined;
  }
  return { model: model.id, thinking, contextSize };
}

export function warmReplyMatchesModel(modelId, completion, savedReply) {
  // Chat GET only exposes answeringModel for a fallback. The done event also identifies normal replies.
  const answeringModel = completion?.answeringModel;
  return (
    savedReply?.status === "complete" &&
    answeringModel?.provider === "github-copilot" &&
    answeringModel.id === modelId &&
    !completion.fallbackReason &&
    !completion.modelFallback &&
    !savedReply.fallbackReason &&
    !savedReply.modelFallback
  );
}
