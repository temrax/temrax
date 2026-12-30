# Security

Send suspected vulnerabilities to the maintainers through [GitHub's private vulnerability reporting form](https://github.com/temrax/temrax/security/advisories/new). You can also open the repository's **Security** tab and select **Report a vulnerability**.

Report anything that makes Temrax run, read, send or change something that [What Temrax needs and what it does](docs/delivery/needs.md) rules out, whether the cause is our mistake or content from a repository, a pull request or a model. Examples are a leaked key, a file sent without a release, or a command started by a file that is only being reviewed. Not a vulnerability by itself: what a project's own tests do with your rights, and what you set yourself.

Only a person running `temrax ui` in a local terminal can start a temporary service. Report a
listener on any address other than `127.0.0.1`, another page receiving project data, or a listener
that stays open after the [shutdown period](docs/delivery/needs.md#network) or Ctrl+C.
`--file`, `--no-open` and `TEMRAX_UI=file` must open no port.
The service cannot protect against another program running under the same user account.
Such a program can already read that user's files.

Include the affected version, the behavior you observed and its impact. Keep vulnerability details out of public issues and pull requests. Remove credentials and personal information from any examples.

You usually get a first answer within three working days. Fixes land in the newest release only; older versions get a deprecation notice on npm when a vulnerability affects them. We also warn through a GitHub security advisory and the changelog.
