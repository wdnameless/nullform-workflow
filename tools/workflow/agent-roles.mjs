export const AGENT_ROLES = Object.freeze([
  { id: "orchestrator", label: "Orchestrator", description: "Task routing, planning, and delegation" },
  { id: "designer", label: "Designer", description: "UI/UX implementation and visual verification" },
  { id: "fixer", label: "Fixer", description: "Core logic, backend, algorithms, and TDD" },
  { id: "reviewer", label: "Reviewer", description: "Code review, security, and quality analysis" },
  { id: "oracle", label: "Oracle", description: "Independent blind acceptance and test-gap audit" },
  { id: "explorer", label: "Explorer", description: "Fast repository and symbol exploration" },
  { id: "librarian", label: "Librarian", description: "External library and API source research" },
]);

export const AGENT_ROLE_IDS = Object.freeze(AGENT_ROLES.map((role) => role.id));

const MODEL_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._/-]*(?::[a-z][a-z0-9-]{0,31})?$/;
const MAX_SELECTOR_LENGTH = 200;

export function isValidModelSelector(value) {
  if (typeof value !== "string" || value.length > MAX_SELECTOR_LENGTH) return false;
  if (value === "") return true;
  return MODEL_SELECTOR.test(value);
}

export function emptyRoleAssignments() {
  return Object.fromEntries(AGENT_ROLE_IDS.map((id) => [id, ""]));
}
