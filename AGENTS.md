# AGENTS.md

## Commits and pushes

Before pushing, check every new commit in the push range. Each commit must follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) and include the three body sections below, in order. This also applies to squash commits. Leave existing published history unchanged.

Use `feat:` for features, `fix:` for bug fixes, and a suitable type such as `docs:` or `test:` for other changes. A scope is optional. Mark breaking changes with `!` before the colon or a `BREAKING CHANGE:` footer.

```text
docs: document direct installation from GitHub

[Problem]
Readers only had instructions for installing from a local checkout.

[Solution]
Document Pi's GitHub package install command.

[Self-Test Report]
- Ran the install command in a clean Pi configuration: passed.
```

In `[Self-Test Report]`, list the checks you actually ran and their results. If a check was skipped or blocked, say which one and why.

## Contributing

- Keep each pull request focused on one change. For bug reports, include the Pi version, operating system, and steps to reproduce.
- Run `npm test` for extension or packaging changes. For documentation-only changes, verify the links and any commands you changed, as applicable.
- Use the same three sections in pull request descriptions. Use sanitized examples and logs; keep credentials and private project details out of commits, issues, and pull requests.
