# OMP daily runtime
## Purpose and context
Keep the user-selected chat in charge, avoid surprise provider changes and avoid exposing credentials. Node 24, Windows, installed OMP.
## Steps and owners
1. MCP owner: test throttling and redaction without network.
2. Roles owner: test native config editing against temporary homes; preserve overrides and custom text.
3. Clients owner: restrict delegation and run synthetic checks without repository data.
4. Parent deploys after tests, then verifies fresh OMP and invokes independent acceptance. Restore local backup on failure. Never print tokens.
## Progress and decisions
Inventory complete. Use native modelRoles and task.agentModelOverrides, not a second registry. Active memory incident retired. Third party login is user-owned.
