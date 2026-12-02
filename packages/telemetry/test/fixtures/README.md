# Recorded examples

One recorded example per telemetry source. Each is built by hand, and every value in it is
invented: commits and digests repeat one digit, names start with `example`.

| File                          | Source adapter  | Format version | Origin                                                                                          |
| ----------------------------- | --------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| `router-result-v1.json`       | `router-result` | `1`            | written from the result schema version 1 of `@temrax/schema`; it passes `parseResult`           |
| `verify-result-recorded.json` | `verify-result` | `recorded-1`   | written from the field list of the recorded verify-result format in the package README, 17 keys |

The tests derive every invalid and unknown-version twin from these files at run time.
