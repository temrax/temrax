# Linux test parts

Every Node line of a run uses the same partition of the four workspace test patterns, or
on a pull request of the selected files. The plan contract carries the Linux parts once.
Each runner checks the patterns against `package.json`, expands them on its checkout and
rejects extra or repeated files before running its part. Outside a pull request it also
rejects a plan that misses a file of the checkout.

The shared planner models three concurrent files in path order. It tries up to twelve
Linux parts per line and 36 Windows parts, then takes the smallest count within
five percent of the fastest prediction. This keeps a long individual test from driving
up the job count when more runners cannot shorten it. A file without a measurement
weighs 30 seconds. Without a usable table every file weighs the same. The installed runner
uses the same balance with [at most eight parts](verify-parts.md).

The Linux weights are medians of hosted Node 26 runs. The queue verifier uses the same
table for its parts. To replace it, save one log per Linux part from a full run and pass
all those logs together. The tool takes the median per file and requires a positive
measurement for every file in the current suite.

```sh
node scripts/ci/windows-times.ts --platform linux <log> ...
```

The same command with `--platform windows` or without the option refreshes the Windows table.
