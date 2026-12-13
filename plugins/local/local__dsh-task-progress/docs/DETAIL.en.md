# Request progress

One slim bar above the composer that says roughly how far the current request has got:

```
▓▓▓▓▓▓░░░░  about 62% · 3/7
```

![Preview](preview.svg)

The row does not exist while the model is idle. When a turn ends it shows “done” for three
seconds and then disappears.

## Where the number comes from

The amount of work in a turn is not known in advance, so this is an **estimate**, not a
measurement.

- **With a todo list** (maintained by the model through `todo_write`): completed items count
  one, the in-progress item counts half, blended 75/25 with the time estimate. The row also
  shows a `3/7` count.
- **Without a todo list**: elapsed time against a conservative per-Session budget on an
  exponential curve. The budget is never below 15 minutes — the full timeouts of the longest
  blocking tools (persistent bash 5 min + `jobs.wait` 10 min) — plus a learned slow-turn
  high-water. It deliberately over-estimates rather than under-estimates.
- A running turn is capped at 99% and rounds up; `100%` is reserved for a real finish.

## Edges

- A leftover “all done” list from the previous turn is not trusted until the model rewrites it.
- Switching Sessions and reloading resume the same clock; background turns are heartbeated
  every 30 seconds.
- Guessed starts and turns that ended with an agent error never move the learned average.
- A hidden tab pauses the one-second repaint and catches up once when it returns.

## What it reads and sends

Only the Session's `todos` projection and the local Session list's `running` flags. Timings
live in the browser's `localStorage` / `sessionStorage`. No network calls, no Session writes,
no extra model requests.

## Compatibility

DeepSeek Harness 0.2.2-rc.1 or newer, Web and desktop. One browser module for phones and
desktops; narrow screens keep the percentage visible, and high-contrast or forced-colors
preferences are honoured, and a pending approval freezes the estimate and says "Waiting for you".
