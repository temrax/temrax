import { createHash } from 'node:crypto';
import requestV2 from '../stack-request-v2.schema.json' with { type: 'json' };
import responseV2 from '../stack-response-v2.schema.json' with { type: 'json' };
import requestV1 from '../stack-request-v1.schema.json' with { type: 'json' };
import responseV1 from '../stack-response-v1.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, readVersionToken } from './json-text.ts';
import { stepDraftIsCanonical, stepIdentity } from './verify.ts';
import {
  StackProtocolRefusal,
  type StackAnswer,
  type StackOperation,
  type StackOutputs,
  type StackRequest,
  type StepDraft,
} from './stack-protocol-types.ts';
import type { StepBody } from './verify-types.ts';

export * from './stack-protocol-types.ts';

const matchesExactRequest = compileResultSchema(requestV2);
const matchesExactResponse = compileResultSchema(responseV2);
const matchesRequest = compileResultSchema(requestV1);
const matchesResponse = compileResultSchema(responseV1);
/** At most 16 MiB of UTF-8 per message, checked on the encoded bytes before decoding. */
const maximumMessageBytes = 16 * 1024 * 1024;
function decodeMessage(text: string): unknown {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumMessageBytes)
    throw new StackProtocolRefusal('invalid_document');
  return decodeJsonText(text, maximumMessageBytes, refuse);
}
const refuse = (code: StackProtocolRefusal['code']) => new StackProtocolRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new StackProtocolRefusal('invalid_document');
}
function sortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}
function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}
const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + BigInt(value), 0n);
/** Files of a step's cases: each one of its members, of its test kind. */
function filesOfStep(
  files: readonly { readonly path: string; readonly testKind: string }[],
  step: StepBody,
): boolean {
  const members = new Set(step.members);
  return files.every((file) => members.has(file.path) && file.testKind === step.testKind);
}
/** Whether `path` is one of `outputs` or lies in an output folder. */
function withinOutputs(path: string, outputs: readonly string[]): boolean {
  return outputs.some(
    (output) => output === path || (output.endsWith('/') && path.startsWith(output)),
  );
}
const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** SHA-256 (lowercase hex) of the exact UTF-8 bytes of a request; a response echoes it. */
export function stackRequestDigest(request: string): string {
  return createHash('sha256').update(request, 'utf8').digest('hex');
}

function checkDraft(draft: StepDraft): void {
  invalidUnless(stepDraftIsCanonical(draft));
}
function checkStep(step: StepBody): void {
  const { id, ...draft } = step;
  checkDraft(draft);
  invalidUnless(id === stepIdentity(draft));
}

function checkRequest(request: StackRequest): void {
  // Every string is well-formed Unicode; a lone surrogate names no file and no value.
  invalidUnless(strings(request).every((value) => value.isWellFormed()));
  switch (request.operation) {
    case 'layout':
      invalidUnless(sortedUnique(request.input.paths));
      break;
    case 'affected':
      invalidUnless(sortedUnique(request.input.changed));
      break;
    case 'steps':
      invalidUnless(unique(request.input.groups.map((group) => group.group)));
      for (const group of request.input.groups) invalidUnless(sortedUnique(group.members));
      break;
    case 'inventory': {
      request.input.steps.forEach(checkStep);
      const ids = request.input.steps.map((step) => step.id);
      invalidUnless(unique(ids));
      // At most one listing report per requested step.
      const reported = request.input.reports.map((entry) => entry.step);
      invalidUnless(unique(reported) && reported.every((id) => ids.includes(id)));
      break;
    }
    case 'evidence':
      checkStep(request.input.step);
      break;
  }
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isRecord(value)) return Object.values(value).flatMap(strings);
  return [];
}

/**
 * Reads one request exactly, as an adapter does with its stdin: size (at most 16 MiB), JSON
 * syntax, duplicate and reserved keys, fixed secret shapes, the exact `version` token, the closed
 * structure of the operation, then the request rules. Anything else refuses.
 */
export function parseStackRequest(text: string): StackRequest {
  const document = decodeMessage(text);
  const supportsDetail =
    isRecord(document) && (document.operation === 'inventory' || document.operation === 'evidence');
  const version = readVersionToken(document, 'version', supportsDetail ? [1, 2] : [1], refuse);
  invalidUnless(version === 2 ? matchesExactRequest(document) : matchesRequest(document));
  const request: StackRequest = JSON.parse(text);
  checkRequest(request);
  return request;
}

/** Writes the request text the core sends; the same text is the input of its digest. */
export function stackRequestText<K extends StackOperation>(
  operation: K,
  tree: string,
  input: Extract<StackRequest, { operation: K }>['input'],
  version: 1 | 2 = 1,
): string {
  const text = JSON.stringify({ protocol: 'temrax-stack', version, operation, tree, input });
  parseStackRequest(text);
  return text;
}

/** A step supplies complete detail or explicitly declares it unavailable on every file. */
function checkDetail(files: readonly import('./stack-protocol-types.ts').InventoryFile[]) {
  if (files.length > 0 && files.every((file) => file.detail === null)) return false;
  for (const file of files)
    invalidUnless(file.detail?.length === file.cases && unique(file.detail.map((row) => row.id)));
  return true;
}

const checks: {
  readonly [K in StackOperation]: (
    output: StackOutputs[K],
    request: Extract<StackRequest, { operation: K }>,
  ) => void;
} = {
  describe(output) {
    for (const list of [output.pathClasses, output.testKinds, output.riskClasses])
      invalidUnless(sortedUnique(list));
    const runners = output.runners.map((entry) => entry.runner);
    invalidUnless(sortedUnique(runners));
    for (const draft of output.fixed) {
      checkDraft(draft);
      invalidUnless(draft.fixed);
      invalidUnless(draft.testKind === null || output.testKinds.includes(draft.testKind));
      invalidUnless(draft.runner === null || runners.includes(draft.runner));
      invalidUnless(draft.risks.every((risk) => output.riskClasses.includes(risk)));
    }
  },
  layout(output, request) {
    // Each requested path exactly once, in request order.
    invalidUnless(
      sameList(
        output.classes.map((entry) => entry.path),
        request.input.paths,
      ),
    );
  },
  affected(output, request) {
    invalidUnless(sortedUnique(output.tests.map((test) => test.path)));
    invalidUnless(unique(output.groups.map((group) => group.group)));
    for (const group of output.groups) invalidUnless(sortedUnique(group.members));
    invalidUnless(sortedUnique(output.unknown));
    const changed = new Set(request.input.changed);
    invalidUnless(output.unknown.every((path) => changed.has(path)));
  },
  steps(output, request) {
    const groups = new Map(
      request.input.groups.map((group) => [group.group, new Set(group.members)] as const),
    );
    for (const entry of output.steps) {
      const members = groups.get(entry.group);
      invalidUnless(members !== undefined);
      checkDraft(entry.step);
      // A proposed step runs only members of the group it was asked for.
      invalidUnless(entry.step.members.every((member) => members!.has(member)));
      // A listing command follows the argument rule of its step's own command.
      if (entry.listing !== null) {
        const { report: _report, stdout: _stdout, ...command } = entry.listing;
        checkDraft({ ...entry.step, command });
      }
      // A test step names where its report comes from; a file report is one of its outputs.
      invalidUnless(entry.step.class !== 'test' || entry.report !== null);
      if (entry.report !== null && !entry.report.stdout)
        invalidUnless(withinOutputs(entry.report.path, entry.step.outputs));
      invalidUnless(
        (entry.qualification.reason === null) === (entry.qualification.outcome === 'qualified'),
      );
    }
  },
  inventory(output, request) {
    invalidUnless(
      sameList(
        output.steps.map((entry) => entry.step),
        request.input.steps.map((step) => step.id),
      ),
    );
    const reported = new Set(request.input.reports.map((entry) => entry.step));
    for (const [index, entry] of output.steps.entries()) {
      invalidUnless((entry.files !== null) === (entry.outcome === 'listed'));
      if (entry.files === null) continue;
      // Listed cases come from the report of a listing the core ran for this step.
      invalidUnless(reported.has(entry.step));
      invalidUnless(sortedUnique(entry.files.map((file) => file.path)));
      invalidUnless(filesOfStep(entry.files, request.input.steps[index]!));
      if (request.version === 2) checkDetail(entry.files);
    }
  },
  evidence(output, request) {
    const { cases, files, images } = output;
    invalidUnless(output.step === request.input.step.id);
    if (request.version === 2) {
      invalidUnless(output.reportDigest === request.input.reportDigest);
      // Extras must fit in the non-passing outcomes. Each file can account for at
      // most its own failures. Any remaining extras consume skips from the step.
      let requiredSkips = 0n;
      for (const file of files) {
        const extra = file.unlistedNonPassing;
        if (extra === undefined) continue;
        invalidUnless(file.detail === null && extra <= file.cases);
        requiredSkips += BigInt(Math.max(0, extra - file.failed));
      }
      invalidUnless(requiredSkips <= BigInt(cases.skipped));
      if (checkDetail(files)) {
        let passed = 0;
        for (const file of files) {
          invalidUnless(
            file.detail!.filter((row) => row.outcome === 'failed').length === file.failed,
          );
          passed += file.detail!.filter((row) => row.outcome === 'passed').length;
        }
        invalidUnless(passed === cases.passed);
      }
    }
    invalidUnless(sum([cases.passed, cases.failed, cases.skipped]) === BigInt(cases.total));
    invalidUnless(sortedUnique(files.map((file) => file.path)));
    invalidUnless(filesOfStep(files, request.input.step));
    invalidUnless(files.every((file) => file.failed <= file.cases));
    invalidUnless(sum(files.map((file) => file.cases)) === BigInt(cases.total));
    invalidUnless(sum(files.map((file) => file.failed)) === BigInt(cases.failed));
    invalidUnless(unique(images.map((image) => image.case)));
    // Image evidence needs its capture conditions and covers only an image obligation.
    if (images.length > 0)
      invalidUnless(output.fingerprint !== null && request.input.step.needs.capture);
  },
};

/**
 * Reads an adapter's response to `request` exactly: size, JSON syntax, duplicate and reserved
 * keys, fixed secret shapes, the exact `version` token, the echo of operation and request digest
 * (`mismatched_answer`), the closed structure of the operation's answer, then the answer rules
 * against the request. A refused answer is returned as data; every refusal of the reader blocks.
 */
export function parseStackResponse<K extends StackOperation>(
  response: string,
  request: string,
): StackAnswer<K> {
  const sent = parseStackRequest(request) as Extract<StackRequest, { operation: K }>;
  const document = decodeMessage(response);
  readVersionToken(document, 'version', [sent.version], refuse);
  if (
    !isRecord(document) ||
    document.operation !== sent.operation ||
    document.request !== stackRequestDigest(request)
  )
    throw new StackProtocolRefusal('mismatched_answer');
  invalidUnless(sent.version === 2 ? matchesExactResponse(document) : matchesResponse(document));
  const answer: StackAnswer<K> = JSON.parse(response);
  invalidUnless(strings(answer).every((value) => value.isWellFormed()));
  if (answer.outcome === 'answered') checks[sent.operation](answer.output as never, sent as never);
  return answer;
}
