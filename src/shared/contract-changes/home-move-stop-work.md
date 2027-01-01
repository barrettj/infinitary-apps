The start step reports optional `stoppingWork: true` while a destination stops its work before a first mate move takes it over.
An abandon request with `cancelWorkStop: true` only cancels that stop; it never drops the move and returns `cancelling: true` only when the destination accepted the cancellation.
The old home still waits for the arrive's refusal and the destination's ordinary abandon acknowledgement before starting there again.
An older home ignores the progress field and offers no Cancel after the last copy; a newer home sends no stop cancellation to a destination that did not report it.
