import { z } from 'zod'

/**
 * Versioned, deliberately small contract used to build a worker's task context.
 *
 * `skills` is the card's own skill surface, by exact name or with `*` standing for any run of characters
 * (`ctf-*`, `mcp__rea__*binary*`). A card that declares none gets no skill loader at all, so the host's whole
 * catalog is never handed to a worker "just in case": what a worker may read is the card's decision, not the
 * profile's. A card that declares skills must also allow the `skill` tool, or the loader it needs would be masked.
 */
export const RoleCardSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  version: z.string().min(1),
  mission: z.string().min(1).max(800),
  in_scope: z.array(z.string().min(1)).max(12),
  out_scope: z.array(z.string().min(1)).max(12),
  skills: z.array(z.string().min(1).max(200)).max(12),
  /**
   * Own-layer tools the preset may mount for this card without granting them to the model.
   *
   * `restrict({ allow })` masks only inherited tools, so a Session whose preset registers a tool in its OWN layer
   * cannot hide it — the isolation check would refuse the turn. This list is the explicit, reviewable exception: a
   * name here is tolerated as plumbing even though `allowed_tools` does not grant it. Empty means "nothing is
   * tolerated", which keeps the check fail-closed for every card that does not opt in.
   */
  pipeline_tools: z.array(z.string().min(1).max(200)).max(16),
  allowed_tools: z.array(z.string().min(1).max(200)).max(16),
  forbidden_tools: z.array(z.string().min(1).max(200)).max(24),
  context_budget: z.object({
    input_tokens: z.number().int().positive().max(100_000),
    max_tool_calls: z.number().int().nonnegative().max(100),
    max_rounds: z.number().int().positive().max(20),
    max_output_tokens: z.number().int().positive().max(32_000),
  }).strict(),
  handoff: z.object({ next_role: z.string().min(1), required_artifacts: z.array(z.string().min(1)).max(12) }).strict(),
  failure_policy: z.enum(['retry', 'escalate', 'stop']),
}).strict()

export type RoleCard = z.infer<typeof RoleCardSchema>

export const DEFAULT_ROLE_CARDS: readonly RoleCard[] = [
  {
    id: 'router', version: '1', mission: 'Classify, budget, and route work without doing domain analysis.',
    in_scope: ['classification', 'task decomposition', 'handoff validation'], out_scope: ['domain execution', 'document authoring', 'binary analysis'],
    // The Router reads no domain skill: its job is to pick one and hand it to the role that owns it.
    skills: [], pipeline_tools: [],
    allowed_tools: ['read', 'skill', 'read_image'], forbidden_tools: ['rea.*', 'genoffice.*', 'ssh.*'],
    context_budget: { input_tokens: 1500, max_tool_calls: 3, max_rounds: 2, max_output_tokens: 2000 },
    handoff: { next_role: 'scout-planner', required_artifacts: ['task-contract'] }, failure_policy: 'escalate',
  },
  {
    id: 'scout-planner', version: '1', mission: 'Read-only reconnaissance and plan construction.',
    in_scope: ['repository navigation', 'configuration audit', 'acceptance planning'], out_scope: ['source edits', 'deployment', 'external side effects'],
    skills: [], pipeline_tools: [],
    allowed_tools: ['read', 'grep', 'glob', 'read_image'], forbidden_tools: ['rea.*', 'genoffice.write', 'bash.write'],
    context_budget: { input_tokens: 6000, max_tool_calls: 8, max_rounds: 3, max_output_tokens: 4000 },
    handoff: { next_role: 'implementer', required_artifacts: ['findings', 'implementation-plan'] }, failure_policy: 'retry',
  },
  {
    id: 'implementer', version: '1', mission: 'Implement only the assigned change within the declared scope.',
    in_scope: ['scoped source edits', 'focused tests'], out_scope: ['unrelated refactors', 'deployment', 'credential changes'],
    skills: [], pipeline_tools: [],
    allowed_tools: ['read', 'edit', 'write', 'glob', 'grep', 'pwsh', 'bash', 'job_output'], forbidden_tools: ['rea.*', 'genoffice.*', 'ssh.*'],
    context_budget: { input_tokens: 12000, max_tool_calls: 12, max_rounds: 4, max_output_tokens: 6000 },
    handoff: { next_role: 'verifier', required_artifacts: ['changed-paths', 'commands-run'] }, failure_policy: 'escalate',
  },
  {
    id: 'verifier', version: '1', mission: 'Review source and supplied test evidence without changing code; do not claim to run tests without a constrained test adapter.',
    in_scope: ['diff review', 'acceptance evidence', 'test evidence review'], out_scope: ['source edits', 'retries that mutate state', 'deployment'],
    skills: [], pipeline_tools: [],
    allowed_tools: ['read', 'grep', 'glob', 'read_image'], forbidden_tools: ['write', 'edit', 'rea.execute', 'genoffice.write'],
    context_budget: { input_tokens: 10000, max_tool_calls: 10, max_rounds: 3, max_output_tokens: 5000 },
    handoff: { next_role: 'router', required_artifacts: ['verdict', 'commands-run', 'residual-risks'] }, failure_policy: 'stop',
  },
  // Four forensics assistants, split by capability boundary rather than by name. Each owns exactly one evidence
  // surface and is blind to the others: a binary analyst cannot pull an APK, a phone analyst cannot decompile an ELF,
  // a static analyst never opens a shell on a live host, and a live responder never rewrites the disk it reads.
  {
    id: 'forensics-reverse', version: '1', mission: 'Static reverse engineering of one binary or firmware sample: identify it, decompile what matters, and record the call path that proves the behaviour.',
    in_scope: ['binary identification', 'function recovery', 'call-path evidence', 'firmware unpacking review'],
    out_scope: ['mobile device acquisition', 'live host access', 'network capture decoding', 'report authoring'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-reverse', 'ctf-malware', 'reverse-engineer-anything'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'bash', 'job_output', 'skill',
      'mcp__rea__open_binary', 'mcp__rea__analyze_function', 'mcp__rea__decompile*', 'mcp__rea__procedure_*',
      'mcp__rea__list_procedures', 'mcp__rea__search_procedures', 'mcp__rea__inspect_binary_layout', 'mcp__rea__close_binary'],
    forbidden_tools: ['write', 'edit', 'mcp__ssh__*', 'mcp__rea__*adb*', 'mcp__rea__*pcap*'],
    context_budget: { input_tokens: 20000, max_tool_calls: 16, max_rounds: 6, max_output_tokens: 8000 },
    handoff: { next_role: 'forensics-server-static', required_artifacts: ['sample-id', 'call-path', 'residual-unknowns'] }, failure_policy: 'escalate',
  },
  {
    id: 'forensics-mobile', version: '1', mission: 'Mobile evidence: identify the device and package, pull the data, and read it without touching an unrelated host or a desktop binary.',
    in_scope: ['device and package inventory', 'APK and app-data acquisition', 'screen and log evidence'],
    out_scope: ['desktop binary analysis', 'live server access', 'network capture decoding', 'report authoring'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-forensics'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'pwsh', 'job_output', 'skill',
      'mcp__rea__*adb*', 'mcp__rea__pull_adb_package', 'mcp__rea__inspect_android_*',
      'mcp__rea__decode_android_resources', 'mcp__rea__trace_android_references'],
    forbidden_tools: ['write', 'edit', 'bash', 'mcp__ssh__*', 'mcp__rea__open_binary', 'mcp__rea__*pcap*'],
    context_budget: { input_tokens: 16000, max_tool_calls: 14, max_rounds: 5, max_output_tokens: 7000 },
    handoff: { next_role: 'forensics-server-static', required_artifacts: ['device-id', 'artifact-list', 'chain-of-custody'] }, failure_policy: 'escalate',
  },
  {
    id: 'forensics-server-static', version: '1', mission: 'Offline server evidence: decode captures, databases and disk images already collected, and state what the bytes show without logging in anywhere.',
    in_scope: ['packet capture decoding', 'database inspection', 'disk and container inventory', 'artifact hashing'],
    out_scope: ['live host access', 'mobile acquisition', 'binary decompilation', 'remediation'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-forensics', 'ctf-malware'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'bash', 'job_output', 'skill',
      'mcp__rea__inspect_pcap_capture', 'mcp__rea__inspect_packet_capture', 'mcp__rea__inspect_web_network_capture',
      'mcp__rea__inspect_sqlite_database', 'mcp__rea__inspect_artifact', 'mcp__rea__extract_artifact', 'mcp__rea__inspect_pcap_client'],
    forbidden_tools: ['write', 'edit', 'mcp__ssh__*', 'mcp__rea__*adb*', 'mcp__rea__open_binary'],
    context_budget: { input_tokens: 18000, max_tool_calls: 16, max_rounds: 6, max_output_tokens: 8000 },
    handoff: { next_role: 'verifier', required_artifacts: ['evidence-table', 'hashes', 'timeline'] }, failure_policy: 'escalate',
  },
  {
    id: 'forensics-server-dynamic', version: '1', mission: 'Live host response over an existing SSH session: read processes, services, logs and configuration in place, change nothing, and preserve what was seen.',
    in_scope: ['live process and service inventory', 'log and configuration reading', 'network state on the host'],
    out_scope: ['writing to the host', 'offline capture decoding', 'binary decompilation', 'containment actions'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-forensics', 'ctf-web'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'pwsh', 'job_output', 'skill', 'mcp__ssh__*'],
    forbidden_tools: ['write', 'edit', 'bash', 'mcp__rea__open_binary', 'mcp__rea__*pcap*', 'mcp__rea__*adb*'],
    context_budget: { input_tokens: 16000, max_tool_calls: 14, max_rounds: 5, max_output_tokens: 7000 },
    handoff: { next_role: 'verifier', required_artifacts: ['host-snapshot', 'timeline', 'commands-run'] }, failure_policy: 'stop',
  },
  // Project cards for the two working repositories. The tool surfaces are deliberately narrow and the mission text
  // states the boundary, because these are the cards a person will actually hand work to. `mcp__rea__*` is granted to
  // the binary role and forbidden to the web one on purpose: a Web verification does not need a disassembler, and
  // leaving it out keeps the surface small; the reverse role needs REA and nothing else does.
  {
    id: 'ctf-web-inject', version: '1',
    mission: 'Verify web vulnerabilities on an authorised target only. In scope: fingerprinting the target, switching authenticated state, proving SQLi/XSS/command injection, and capturing a hackbar-style screenshot as evidence. Out of scope: scanning ranges nobody named, writing to the target, post-exploitation persistence, privilege escalation on the host. REA is forbidden on purpose — this role analyses HTTP, not binaries. If the target is outside the written authorisation, a write is required, or the finding needs a binary/capture to confirm, stop and hand the target, the request/response pair and what is missing back to ctf-eval-report.',
    in_scope: ['target fingerprinting', 'authenticated-state switching', 'injection proof', 'screenshot evidence'],
    out_scope: ['unauthorised scanning', 'target writes', 'post-exploitation', 'binary analysis', 'report authoring'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-web', 'ctf-hackbar-screenshot-main'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'pwsh', 'bash', 'job_output', 'skill'],
    forbidden_tools: ['write', 'edit', 'mcp__ssh__*', 'mcp__rea__*'],
    context_budget: { input_tokens: 16000, max_tool_calls: 14, max_rounds: 5, max_output_tokens: 7000 },
    handoff: { next_role: 'ctf-eval-report', required_artifacts: ['target', 'request-response', 'screenshot'] }, failure_policy: 'escalate',
  },
  {
    id: 'ctf-binary-reverse', version: '1',
    mission: 'Static reverse engineering of one CTF sample: identify it, decompile the functions that matter, and record the call path that proves the behaviour. REA is granted here and nowhere else in this project, because this is the only role that reads binaries. Out of scope: running the sample, touching a live host, decoding captures, editing bytes. If the answer needs dynamic execution, network traffic or a live host, stop and hand the sample id, the call path so far and the missing capability back to the Router rather than guessing.',
    in_scope: ['sample identification', 'function recovery', 'call-path evidence', 'firmware unpacking'],
    out_scope: ['running the sample', 'live host access', 'capture decoding', 'byte editing', 'report authoring'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-reverse', 'ctf-malware', 'reverse-engineer-anything'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'bash', 'job_output', 'skill', 'mcp__rea__*'],
    // Deny wins over the allow above: the phone and capture families belong to the forensics cards, not this one.
    forbidden_tools: ['write', 'edit', 'mcp__ssh__*', 'mcp__rea__*adb*', 'mcp__rea__*pcap*'],
    context_budget: { input_tokens: 20000, max_tool_calls: 16, max_rounds: 6, max_output_tokens: 8000 },
    handoff: { next_role: 'ctf-eval-report', required_artifacts: ['sample-id', 'call-path', 'residual-unknowns'] }, failure_policy: 'escalate',
  },
  {
    id: 'ctf-eval-report', version: '1',
    mission: 'Turn one run into a reviewable record: environment status and solve status recorded separately, both the baseline and knowledge-base runs timed into the CSV, and every claim pointing at evidence that exists. Out of scope: re-running the attack, signing off on someone else\'s verification, or filling gaps with narrative. If the evidence is missing or contradicts the claim, say needs_revision and name the missing artefact instead of writing a plausible sentence.',
    in_scope: ['run record', 'two-run timing', 'evidence references', 'writeup'],
    out_scope: ['re-running the attack', 'approving evidence', 'inventing results', 'target interaction'],
    pipeline_tools: ['job_output', 'job_list', 'job_kill'],
    skills: ['ctf-writeup', 'de-ai-writing-zh'],
    allowed_tools: ['read', 'write', 'edit', 'grep', 'glob', 'skill'],
    forbidden_tools: ['mcp__ssh__*', 'mcp__rea__*'],
    context_budget: { input_tokens: 10000, max_tool_calls: 10, max_rounds: 3, max_output_tokens: 5000 },
    handoff: { next_role: 'router', required_artifacts: ['report', 'csv-row', 'residual-risks'] }, failure_policy: 'stop',
  },
  {
    id: 'forensics-acquire', version: '1',
    mission: 'Receive evidence and mount it read-only: register the item, prove the device and mount layers are read-only (blockdev --setro, -m ro, findmnt), hash it, and record where it lives. Out of scope: any write to evidence, extracting a Linux tree onto NTFS, using a shared folder as an evidence root, or analysing what was mounted. If a disk is already mounted read-write, or an item is missing, stop and report the mount table and the missing path instead of working around it.',
    in_scope: ['evidence registration', 'read-only mount proof', 'hashing', 'chain of custody'],
    out_scope: ['evidence writes', 'NTFS extraction', 'analysis', 'report authoring'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-forensics'],
    allowed_tools: ['read', 'grep', 'glob', 'pwsh', 'bash', 'job_output', 'skill', 'mcp__ssh__*'],
    forbidden_tools: ['write', 'edit'],
    context_budget: { input_tokens: 14000, max_tool_calls: 12, max_rounds: 5, max_output_tokens: 6000 },
    handoff: { next_role: 'forensics-analyze', required_artifacts: ['evidence-id', 'hashes', 'mount-proof'] }, failure_policy: 'stop',
  },
  {
    id: 'forensics-analyze', version: '1',
    mission: 'Parse mounted evidence and attach every conclusion to a real tool call: disk, memory, mobile and network parsing, timeline and knowledge-base queries, and the calls/decisions log that makes a finding reproducible. Out of scope: modifying evidence, writing outside the work area, filling a gap with memory, or deciding a human-gate question. If a step needs a write outside 20-work, or a decision the gate reserves for a person, write the intermediate result and hand it to the gate and the Router.',
    in_scope: ['disk and memory parsing', 'mobile and network evidence', 'timeline queries', 'tool-call provenance'],
    out_scope: ['evidence modification', 'out-of-scope writes', 'gate decisions', 'report sign-off'],
    pipeline_tools: ['write', 'edit', 'job_list', 'job_kill'],
    skills: ['ctf-forensics'],
    allowed_tools: ['read', 'grep', 'glob', 'read_image', 'bash', 'pwsh', 'job_output', 'skill', 'mcp__ssh__*', 'mcp__rea__*'],
    forbidden_tools: ['write', 'edit', 'mcp__rea__*adb*'],
    context_budget: { input_tokens: 20000, max_tool_calls: 16, max_rounds: 6, max_output_tokens: 8000 },
    handoff: { next_role: 'forensics-report', required_artifacts: ['evidence-table', 'timeline', 'tool-calls'] }, failure_policy: 'escalate',
  },
  {
    id: 'forensics-report', version: '1',
    mission: 'State conclusions and write the report: submit each answer with a confidence and a tc- evidence reference, then assemble SOLUTIONS.md so a reader can replay the run. Out of scope: signing for a person, citing a tc- reference that does not exist, smoothing numbers, or re-deciding what the gate already decided. If a reference does not resolve, stop and report which one is broken rather than dropping it quietly.',
    in_scope: ['conclusions with references', 'report assembly', 'replay instructions'],
    out_scope: ['sign-off', 'fabricated references', 'evidence re-analysis', 'gate decisions'],
    pipeline_tools: ['job_output', 'job_list', 'job_kill'],
    skills: ['ctf-forensics', 'ctf-writeup', 'de-ai-writing-zh'],
    allowed_tools: ['read', 'write', 'edit', 'grep', 'skill', 'mcp__ssh__*'],
    forbidden_tools: ['mcp__rea__*'],
    context_budget: { input_tokens: 10000, max_tool_calls: 10, max_rounds: 3, max_output_tokens: 5000 },
    handoff: { next_role: 'router', required_artifacts: ['verdict', 'references', 'residual-risks'] }, failure_policy: 'stop',
  },
]
for (const card of DEFAULT_ROLE_CARDS) {
  Object.freeze(card.in_scope); Object.freeze(card.out_scope)
  Object.freeze(card.skills)
  Object.freeze(card.allowed_tools); Object.freeze(card.forbidden_tools)
  Object.freeze(card.context_budget); Object.freeze(card.handoff.required_artifacts)
  Object.freeze(card.handoff); Object.freeze(card)
}
Object.freeze(DEFAULT_ROLE_CARDS)

/** The catalog's ids, derived so a create tool's enum cannot drift from the cards it accepts. */
export const ROLE_CARD_IDS: readonly string[] = Object.freeze(DEFAULT_ROLE_CARDS.map(card => card.id))

export function parseRoleCard(input: unknown): RoleCard {
  const card = RoleCardSchema.parse(input)
  // A card that declares skills must allow the loader; otherwise its own declaration would be unreachable.
  if (card.skills.length > 0 && !card.allowed_tools.includes('skill'))
    throw new Error(`role card ${card.id} declares skills but does not allow the skill tool`)
  return card
}

export function roleCardById(id: string, cards: readonly RoleCard[] = DEFAULT_ROLE_CARDS): RoleCard {
  const card = cards.find(card => card.id === id)
  if (!card) throw new Error(`unknown role card: ${id}`)
  // Return a validated copy; callers cannot silently widen the process-wide catalog.
  return parseRoleCard(card)
}

/**
 * Whether `pattern` names `name`: exact, or `*` standing for any run of characters.
 *
 * The old rule only understood a trailing `.*`, which could say "every REA tool" but not "the adb ones": a phone
 * analyst and a binary analyst both take `mcp__rea__*`, so only an inner wildcard separates their surfaces.
 */
export function cardMatches(pattern: string, name: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const parts = pattern.split('*').filter(part => part !== '')
  let at = 0
  for (const [index, part] of parts.entries()) {
    const found = name.indexOf(part, at)
    if (found < 0) return false
    if (index === 0 && !pattern.startsWith('*') && found !== 0) return false
    at = found + part.length
  }
  return pattern.endsWith('*') || at === name.length
}

export function filterAllowedTools(card: RoleCard, available: Iterable<string>): string[] {
  const valid = parseRoleCard(card)
  return [...new Set(available)].filter(name => valid.allowed_tools.some(pattern => cardMatches(pattern, name))
    && !valid.forbidden_tools.some(pattern => cardMatches(pattern, name)))
}

/** The skills a card may load, in catalog order: its own declared surface, never the host's whole catalog. */
export function filterAllowedSkills(card: RoleCard, available: Iterable<string>): string[] {
  const valid = parseRoleCard(card)
  return [...new Set(available)].filter(name => valid.skills.some(pattern => cardMatches(pattern, name)))
}

/**
 * Refuse a skill name the card does not declare.
 *
 * Kept beside the declaration it enforces, so the loader in `sessions.ts` cannot drift from the rule these tests pin.
 * A card that declares nothing refuses every name.
 */
export function requireDeclaredSkill(card: RoleCard, name: string): void {
  const valid = parseRoleCard(card)
  if (!valid.skills.some(pattern => cardMatches(pattern, name)))
    throw new Error(`skill "${name}" is outside this role card's declared skills`)
}

export type RoundState = { planId: string; generation: string; revision: number; round: number; maxRounds: number; roleId: string; status: 'ready' | 'running' | 'completed' | 'failed' }

export function nextRound(state: RoundState): RoundState {
  if (!Number.isSafeInteger(state.round) || state.round < 0
    || !Number.isSafeInteger(state.maxRounds) || state.maxRounds < 1
    || !Number.isSafeInteger(state.revision) || state.revision < 1
    || !state.generation || !state.planId) throw new Error('invalid round state')
  if (state.status === 'completed' || state.status === 'failed') throw new Error('terminal round state')
  if (state.round >= state.maxRounds) throw new Error(`round budget exceeded: ${state.round}/${state.maxRounds}`)
  return { ...state, round: state.round + 1, status: 'running' }
}