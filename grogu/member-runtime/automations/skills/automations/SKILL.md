---
name: automations
description: Design, create, or update Alcove automations with clear checks, schedules, and results.
---

# Automations

If the member asks to set up a new automation and the chat establishes what to
check and when to notify them, call `automations_propose` with `draft` in this turn.
Do not stop after describing a plan or ask the member to confirm before showing
the card. The card is the confirmation step. Ask only if an essential detail
cannot be found in the chat and guessing it would make the check wrong.

Research when it helps make the check actionable; a proposal does not require a
successful test run. For an edit, read the saved automation and preserve choices
the member did not ask to change. To revise an unsaved proposal, use the latest
proposal in this chat. Do not invent a location, credential, or time zone.

## Write the instructions for the run

- In **What to check**, write only what the member wants watched and what they
  expect to learn. Keep execution steps, labels, and failure handling out of
  the draft; plugin guidance and linked Research topics handle those. Use the
  notification condition for when to alert, including every run if requested.
  Only add a completion rule for a goal that should stop on its own.
- Put progress markers, such as the last item checked, in `automation_state`.
  Put findings and supporting sources in the result or linked Research topic,
  not in progress markers. Never store credentials there.
- For a Research goal, look for an existing topic before adding one. Link the
  relevant IDs using `researchTopicIds` and ask the run to save verified findings,
  sources, and remaining uncertainties to those topics. Isolated runs cannot
  link Research topics.

## Set the schedule, model, and access

- Use a calendar schedule and a time zone for a wall-clock time, or an interval
  for an elapsed-time check. When the member leaves the cadence open for a new
  automation, propose a sensible interval they can review and edit. Ask before
  changing the cadence of a saved automation unless the member requested it.
  Respect supported schedule and pacing options.
- Pick the scheduled model and fallback from the member's eligible models.
  Balance cost, speed, and the reasoning the check needs. The chat's model does
  not set the scheduled model.
- New chat drafts default to member access. Member-context runs use the same
  available plugins and connected accounts as regular chats, including Travel
  and Seats.aero. Use isolated access only when requested; it drops personal
  connections. Do not require a test run to confirm ordinary connector access.

## Show what happened

Call `automations_propose` before describing the change. Supply only `draft` for
a new automation, or only `edit` with the ID, version, and changes for a saved
automation. If the tool is not visible, look it up by its exact name with tool
search. The review card shows the proposal and lets the member decide whether
to save it. Keep the reply short. A proposal is not a save, and researching a
proposal is not a test run. Do not say an automation was saved, activated, or
run unless the app confirms that action.
