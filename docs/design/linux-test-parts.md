# Linux test parts

Both Node lines use the same partition of the four workspace test patterns or of the
selected files. The plan contract carries the Linux parts once. Each runner checks the
patterns against `package.json`, expands them on its checkout and rejects missing, extra
or repeated files before running its part. For a selection it also checks that every
selected file exists in the suite.

The shared planner models three concurrent files in path order. It tries up to eight
Linux parts per line and sixteen Windows parts, then takes the smallest count within
five percent of the fastest prediction. This keeps a long individual test from driving
up the job count when more runners cannot shorten it. A file without a measurement
weighs 30 seconds. Without a usable Linux table, all five Node shards receive the
same complete input and Node divides it by count.

The initial Linux weights come from Node 26 under WSL. They approximate relative costs
until hosted timings are available. To replace them, save one log per Linux part from
a full run and pass all those logs together. The tool takes the median per file and
requires a positive measurement for every file in the current suite.

```sh
node scripts/ci/windows-times.ts --platform linux <log> ...
```

The same command with `--platform windows` or without the option refreshes the Windows table.
