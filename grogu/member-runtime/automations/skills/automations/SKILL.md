---
name: automations
description: Design, create, or update Alcove automations with clear checks, schedules, and results.
access: act
---

# Automations

When the member asks to set up or start a recurring check, show the review card
in this turn. Carry the goal and filters forward from the preceding conversation.
“Notify me on each run” is a complete notification rule. If the cadence is open,
choose a sensible interval for the review card. Omit `model` unless the member
asks to choose one; the app uses their scheduled default.

Call `automations_propose` with only `draft` before replying with a plan or
asking for confirmation. The card is the confirmation step, not a save or
start. Ask only if an essential detail is missing and guessing would make the
check wrong. Do not require a test run or another connector lookup to draft a
check the member already described.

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
  for an elapsed-time check. Do not invent a location or time zone. For a saved
  automation, preserve cadence and model unless the member asks to change them.
- New chat drafts default to member access. Member-context runs use the same
  available plugins and connected accounts as regular chats, including Travel
  and Seats.aero. Use isolated access only when requested; it drops personal connections.

## Show what happened

To revise an unsaved draft, use the latest card in this chat. To edit a saved
automation, read it first, then call `automations_propose` with only `edit` and
its ID, version, and changes. If the tool is not visible, look up its exact
name with tool search. Keep the reply short; do not say an automation was saved,
activated, or run unless the app confirms that action.
