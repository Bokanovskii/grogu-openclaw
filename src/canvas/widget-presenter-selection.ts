import type {
  WidgetPresenter,
  WidgetPresenterContext,
} from "../plugins/plugin-registration.types.js";

export function resolveCurrentChannelWidgetPresenter(
  presenters: readonly WidgetPresenter[],
  context: WidgetPresenterContext,
): Extract<WidgetPresenter, { target: "current_channel" }> | undefined {
  const matches = presenters.filter(
    (presenter): presenter is Extract<WidgetPresenter, { target: "current_channel" }> => {
      if (presenter.target !== "current_channel") {
        return false;
      }
      try {
        return presenter.match(context);
      } catch {
        return false;
      }
    },
  );
  return matches.length === 1 ? matches[0] : undefined;
}
