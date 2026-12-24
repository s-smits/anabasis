export const CORRECTNESS_MODEL_DIR = "correctness-model/";

export const AGENT_DIR = "agent/";

export const EVALUATOR_FILE = "evaluator.ts";
export const EVALUATOR_PY_FILE = "evaluator.py";

export const INSTRUCTION_FILE = "INSTRUCTION.md";

export const GUIDE_FILE = "BUILT_AGENTS.md";

export const CHECK_BRIEF = "brief.json";
export const BRIEF_FILE = `correctness-model/${CHECK_BRIEF}`;

export const TASKS_FILE = "correctness-model/tasks.json";

export const CONTROLS_FILE = "correctness-model/controls.json";

export const TOOLS_SPEC_FILE = "agent/tools-spec.json";

export const TOOL_TREE_DIR = ".toolchain";

export const TOOL_HOST_DIR = "host";

export const TOOL_TREE_ENV = "env.sh";

export const TOOL_TREE_SETUP = "setup";

export const AGENTS_MD = "AGENTS.md";

export const SUBMIT_HOOK = { path: "hooks/before_submit", seconds: 30, bytes: 4096 } as const;

export const WITHDRAWN_HOOKS = ["hooks/start", "hooks/after_command"] as const;

export const CODING_TOOLS = ["read", "bash", "edit", "write"] as const;

export const BYTECODE = /(^|\/)__pycache__(\/|$)/u;
