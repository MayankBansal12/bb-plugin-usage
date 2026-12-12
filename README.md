# bb-plugin-usage

Track coding-agent tokens, cost, and subscription limits across every machine enrolled in BB.

![Usage dashboard](https://5kas5z928t.ufs.sh/f/wBHVA4PQTleAMvssUiregkXmOAPY4ndWVuS718FbTZLDztxM)

## Features

- **Your agents, one click away**: Codex, Claude Code, OpenCode, Pi, Antigravity, Grok, and Cursor are tracked out of the box. GitHub Copilot, DeepSeek Harness, Devin, FX, Kilo Code, Prime Agent, and Thaura are in the Add agent catalog, and bb sets up any other agent for you, logo included.
- **Cost and tokens**: daily charts and shares by agent or model provider, priced at standard API rates from [models.dev](https://models.dev).
- **Breakdowns**: by model, project, or day, filtered by machine, agent, provider, and the last 7, 30, or 90 days.
- **Subscription limits**: plan windows for Claude Code, Codex, Cursor, Grok Build, and OpenCode Go, including every Account Pooler account.
- **What to use next**: each card says when an account is good to use now, running low, or out, and a banner suggests which one to use first.
- **Private**: prompts and message content never leave the machine.

![Subscriptions and limits](https://raw.githubusercontent.com/MayankBansal12/bb-plugin-usage/main/docs/images/subscriptions.png)

![Usage breakdown](https://5kas5z928t.ufs.sh/f/wBHVA4PQTleAX0mk1Ywqs8NZT3UMHvygFezBaGYxK2w6S1In)

## Install

```sh
bb plugin install git:https://github.com/MayankBansal12/bb-plugin-usage.git@main --yes
```

Requires BB 0.36 or newer. Open **Usage** from the plugin sidebar.

## Develop

```sh
npm install
npm run check
npm test
npm run build
```

Data sources, pricing, and privacy details are in [docs/details.md](docs/details.md).
