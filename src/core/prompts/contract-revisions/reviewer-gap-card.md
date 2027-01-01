# A reviewer's card accepts its builder's proof gaps

INA-30, from a Careful review's report: a reviewer's card bound only to gap requests on its own review task, which holds none, so the reviewer could not give the captain one usable choice for the builder's missing live proof.
The captain's click on a gap card now counts wherever the gaps are asked: on the builder's own card, the first mate's, or the builder's independent reviewer's.

What a reviewer is now told:

- The Careful live validation rules in its brief gain one sentence beside "you cannot grant one": it may ask the captain for the exception on a card of its own, with `emit_card.validation_request` naming the builder's gap requests of one version that wait on no open card, and only the captain's click there records the exception.
- Its gap card is refused as the builder's and the first mate's are: a check approval or an effect, a request the builder does not hold, a gap that changed, a gap another card still up asks, and a merge, settle or write beside it. Each refusal carries the route the first mate's gap card carries, without `task_id`, since the reviewer's card is already bound to its builder.

What the builder is now told: which gaps the captain accepted and which stay held on its reviewer's card, and, when the host refused that card's click, to ask about the current gap on its own card, in the `validation-gaps-decided` and `validation-question-stale` wakes, which name the reviewer's card in place of the first mate's.

Homes: the reviewer's sentence is the review brief's Careful live validation rules (`src/core/orchestrator/reviewBrief.ts`); the route is `gapQuestionOn`'s refusal (`src/core/orchestrator/validationQuestion.ts`); the builder's words are the two wakes.
The first mate's prompt, tools and wakes are unchanged, so its fixed context does not grow; the crewmate prompt and tools are unchanged too.
No served sentence is removed or altered.
