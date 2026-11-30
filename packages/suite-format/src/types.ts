export type TaskKind = 'SHIP' | 'DEFINE' | 'SPEC';

type Identity<K extends TaskKind> = Readonly<{ schemaVersion: 1; id: string; kind: K }>;

export type AgentDocument<K extends TaskKind = TaskKind> = Identity<K> &
  Readonly<{ initialState: string; input: string }>;

export type ReplayExpectation =
  | Readonly<{ outcome: 'merged' }>
  | Readonly<{
      outcome: 'blocked';
      reason: 'stale_base' | 'missing_pr' | 'wrong_state' | 'non_fast_forward';
    }>;

export type ShipAssessment = Identity<'SHIP'> &
  Readonly<{
    reference: string;
    oracle:
      | Readonly<{ mode: 'mechanics'; basis: string; expected: ReplayExpectation }>
      | Readonly<{ mode: 'quality'; basis: string; check: string }>;
  }>;

export type ShipTask = Readonly<{ agent: AgentDocument<'SHIP'>; assessment: ShipAssessment }>;

export type DefineAssessment = Identity<'DEFINE'> &
  Readonly<{
    reference: string;
    ship: ShipTask;
  }>;

export type TargetPoint = Readonly<{
  category: 'order_commitment' | 'late_boundary';
  point: string;
  basis: string;
}>;

export type SpecAssessment = Identity<'SPEC'> &
  Readonly<{
    reference: string;
    resultKind: 'cut_quality';
    targetPoints: readonly TargetPoint[];
  }>;

export type SuiteTask =
  | ShipTask
  | Readonly<{ agent: AgentDocument<'DEFINE'>; assessment: DefineAssessment }>
  | Readonly<{ agent: AgentDocument<'SPEC'>; assessment: SpecAssessment }>;
