# A page start's Windows test

`src/core/browser/pageStarts.windows.integration.test.ts` runs a page's saved start on Windows through PageStarts,
a real Git Bash and Node loopback listener,
its Windows job and Windows' own process table:
a stop during a crewmate's turn leaving the listener serving until the turn ends and then ending only that job,
a shell exiting before the turn ends and the listening job still ending at the turn's end,
a listener still ended after its shell exits,
a virtual environment's `python.exe` and the real interpreter it starts both ended with the browser,
using a CPython installed on the machine, found by its folders without running any Python command,
and what a shell that exited before its page answered left running ended with the browser and by the next start,
though the app was three seconds slow to make the job.
Its cleanup ends only programs it checked as its own, by their birth.
It runs only on Windows, in the Windows check's tests job (`.github/workflows/windows.yml`).
Its budget is 90 s per case, for a hosted Windows machine that stalls starting Git Bash and Node.
