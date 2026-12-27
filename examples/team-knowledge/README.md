# Team knowledge

Four Markdown documents in two bundles, `sales` and `ops`, and a script that
uses them the way an agent does. The store is temporary, so the script leaves
nothing behind.

```sh
./run.sh
```

The script needs `langonrock` on your `PATH`. From a source checkout, use this
command instead:

```sh
LANGONROCK="bun $PWD/../../src/cli.ts" ./run.sh
```

It does these steps:

1. Import the folder as the tenant `acme`.
2. Read the manifest, one row for each document.
3. Search for a question, then read only the `fix` section of the runbook.
4. Write an incident note, and find it with the next search.
5. Read the note back, and list the two commits.

To try it with an agent, import the folder into a store that stays:

```sh
langonrock import sources --data ~/langonrock-demo --tenant acme
claude mcp add langonrock-demo -- langonrock mcp "okf://$HOME/langonrock-demo?tenant=acme"
```

Then ask it what to do when the orders pipeline is late.
