# A reviewer's card accepts its builder's proof gaps

INA-30, from a Careful review's report: a reviewer's card bound only to gap requests on its own review task, which holds none, so the reviewer could not give the captain one usable choice for the builder's missing live proof.
The captain's click on a gap card now counts wherever the gaps are asked: on the builder's own card, the first mate's, or the builder's independent reviewer's.

What a reviewer is now told:

- The Careful live validation rules in its brief gain one sentence beside "you cannot grant one": it may ask the captain for the exception on a card of its own, with `emit_card.validation_request` naming the builder's gap requests of one version that wait on no open card, and only the captain's click there records the exception.
- Its brief's goal line, which told it to emit no card until the host hands findings back, now names that card as the one exception, so the two rules agree: "The verdict report is the whole deliverable of this internal review; emit no card until the host hands findings back for you to put to the captain, except a card asking about the builder's recorded proof gaps, which the Careful live validation rules below allow."
- Its gap card is refused as the builder's and the first mate's are: a check approval or an effect, a request the builder does not hold, a gap that changed, a gap another card still up asks, and a merge, settle or write beside it. Each refusal carries the route the first mate's gap card carries, without `task_id`, since the reviewer's card is already bound to its builder.

What the builder is now told:

- After the captain's click on its reviewer's gap card, one review handoff, as any choice on a reviewer's card brings, with the captain's choice, what went with it and the review history.
  In place of a decision's next step, which asks for the chosen change, it names which gaps the captain accepted and which stay held, in the `validation-gaps-decided` wake's words with the reviewer's card named, says the answer asks for no code change, and then either to report without pushing so the reviewer reads the answer or, once the review has closed, to go on with its brief's next step.
- When the host refused that card's click, to ask about the current gap on its own card, in the `validation-question-stale` wake, which names the reviewer's card in place of the first mate's.

Homes: the reviewer's sentences are the review brief's goal line and Careful live validation rules (`src/core/orchestrator/reviewBrief.ts`); the route is `gapQuestionOn`'s refusal (`src/core/orchestrator/validationQuestion.ts`); the builder's words are the review handoff's gap step (`reviewGapsNext`, `src/core/orchestrator/reportWakes.ts`) and the stale wake.
The first mate's prompt, tools and wakes are unchanged, so its fixed context does not grow; the crewmate prompt and tools are unchanged too.
The one served sentence altered is the review brief's goal line above, widened by its exception; no served sentence is removed.
