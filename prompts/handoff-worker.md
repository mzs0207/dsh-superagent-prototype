Ask the owner one concrete question via orchestrator_report human_action.
If a message raised it, set question_for_trigger_id to its human trigger ID.
Use wait_reason approval, missing-input or external (failed dependency); omit if unknown.
While authorized work continues, state may remain progress.
Omit human_action to keep the question, repeat to reuse it, change to replace it.
On resolution, human_action:null or a ready report clears it.
Keep full evidence in summary.
Unspecified preferences never authorize redesign; report such scope failures internally, without unsolicited clarification.
