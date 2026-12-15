export type UserRole =
  | 'organizer'
  | 'fiscal'
  | 'start_finish'
  | 'results_officer'
  | 'rider'
  | 'saas_admin'
  | 'auditor';

export type EventContext = 'brm' | 'amateur';

export type EventModality =
  | 'BRM 200'
  | 'BRM 300'
  | 'BRM 400'
  | 'BRM 600'
  | 'BRM 1000'
  | 'Estrada Amadora'
  | 'Gravel'
  | 'MTB'
  | 'Contrarrelógio'
  | 'Passeio / Desafio';

export type EventStatus =
  | 'draft'
  | 'published'
  | 'in_operation'
  | 'closed'
  | 'archived';

export type RuleValidationState =
  | 'draft'
  | 'reviewed'
  | 'approved_internally'
  | 'confirmed_by_entity';

export type AuthorizationStatus =
  | 'authorized_brm'
  | 'pending_validation'
  | 'amateur_only';

export type ControlType =
  | 'largada'
  | 'controle_humano'
  | 'controle_autonomo'
  | 'controle_secreto'
  | 'controle_digital'
  | 'chegada';

export type EvidenceRequirement =
  | 'cartao_passaporte'
  | 'qr_digital'
  | 'foto_recibo'
  | 'assinatura_fiscal'
  | 'gps_complementar';

export type InternalResultStatus =
  | 'pending'
  | 'approved_by_organizer'
  | 'dnf'
  | 'dsq'
  | 'rectified';

export type HomologationStatus =
  | 'not_applicable'
  | 'not_submitted'
  | 'submitted'
  | 'questioned'
  | 'homologated'
  | 'rejected';

export type PbpQualificationState =
  | 'Sem histórico elegível'
  | 'Qualificação em andamento'
  | 'Pode iniciar inscrição'
  | 'Aguardando 4º brevet'
  | 'Série completa'
  | 'Homologações pendentes'
  | 'Não elegível';

export interface Tenant {
  id: string;
  name: string;
  cityState: string;
  acpCode: string | null;
  authorizationStatus: AuthorizationStatus;
  sanctionEntity: string;
  sanctionReference: string;
  allowBrm: boolean;
  allowAmateur: boolean;
  contactEmail: string;
}

export interface RuleVersion {
  id: string;
  authorityName: 'ACP' | 'Randonneurs Brasil' | 'Organização Local';
  scope: 'BRM' | 'PBP' | 'Super Randonneur' | 'Amador';
  versionLabel: string;
  language: string;
  publishedAt: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  sourceUrl: string;
  validationState: RuleValidationState;
  reviewedBy: string;
  reviewedAt: string;
  parameters: {
    distancesKm: number[];
    maxHoursByDistance: Record<string, number>;
    minAgeYears: number;
    startToleranceMinutes: number;
    formulaNotes: string;
  };
}

export interface RiderProfile {
  id: string;
  fullName: string;
  email: string;
  birthDate: string; // YYYY-MM-DD
  cityState: string;
  clubAffiliation: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  participationConsentAt: string;
  marketingOptIn: boolean;
  retentionPolicyUntil: string;
}

export interface RouteCoordinate {
  lat: number;
  lon: number;
  ele: number;
  cumKm: number;
}

export interface RouteVersion {
  id: string;
  eventId: string;
  versionNumber: number;
  fileName: string;
  originalGpxXml: string;
  technicalDistanceKm: number;
  elevationGainM: number;
  pointCount: number;
  duplicatePointsDetected: number;
  distanceDiscrepancyFlag: boolean;
  justification: string;
  frozen: boolean;
  createdAt: string;
  createdBy: string;
  previewPoints: RouteCoordinate[];
}

export interface ControlPoint {
  id: string;
  eventId: string;
  orderIndex: number;
  name: string;
  locationLabel: string;
  cumulativeKm: number;
  type: ControlType;
  isSecret: boolean;
  evidenceRequired: EvidenceRequirement;
  instructions: string;
  openTimeUtc: string;
  closeTimeUtc: string;
  formulaVersion: string;
}

export interface Registration {
  id: string;
  eventId: string;
  tenantId: string;
  riderId: string;
  bibNumber: string;
  category: string;
  status: 'pre_registered' | 'confirmed' | 'waitlist' | 'cancelled';
  termsAcceptedAt: string;
  paymentStatus: 'not_applicable_brm' | 'pending' | 'paid' | 'refunded';
  amountCents: number;
  createdAt: string;
}

export interface CheckinRecord {
  id: string;
  eventId: string;
  registrationId: string;
  riderId: string;
  helmetChecked: boolean;
  frontLightChecked: boolean;
  rearLightChecked: boolean;
  reflectiveVestChecked: boolean;
  identityVerified: boolean;
  operatorName: string;
  recordedAtUtc: string;
}

export interface StartWaveRecord {
  id: string;
  eventId: string;
  registrationId: string;
  riderId: string;
  waveName: string;
  officialStartUtc: string;
  operatorName: string;
}

export interface PassageRecord {
  id: string;
  idempotencyKey: string;
  eventId: string;
  tenantId: string;
  controlId: string;
  riderId: string;
  bibNumber: string;
  deviceTimestampUtc: string;
  serverReceivedUtc: string;
  eventTimezone: string;
  origin: 'online_panel' | 'mobile_offline_sync' | 'qr_scan' | 'manual_rectification';
  fiscalName: string;
  deviceId: string;
  evidenceType: EvidenceRequirement;
  evidenceNote: string;
  anomalyFlags: string[];
  supersedesPassageId?: string;
}

export interface IncidentRecord {
  id: string;
  eventId: string;
  tenantId: string;
  riderId: string;
  controlId?: string;
  severity: 'observacao' | 'infracao' | 'seguranca';
  description: string;
  evidenceNote: string;
  recordedBy: string;
  recordedAtUtc: string;
}

export interface AbandonmentRecord {
  id: string;
  eventId: string;
  tenantId: string;
  riderId: string;
  locationLabel: string;
  reason: string;
  recordedBy: string;
  recordedAtUtc: string;
}

export interface ResultRevision {
  id: string;
  eventId: string;
  riderId: string;
  previousStatus: InternalResultStatus;
  newStatus: InternalResultStatus;
  justification: string;
  revisedBy: string;
  revisedAtUtc: string;
}

export interface ResultCalculation {
  id: string;
  eventId: string;
  tenantId: string;
  riderId: string;
  bibNumber: string;
  riderName: string;
  category: string;
  startTimeUtc: string | null;
  finishTimeUtc: string | null;
  elapsedMinutes: number | null;
  maxAllowedMinutes: number;
  controlsPassedCount: number;
  totalRequiredControlsCount: number;
  missingControlNames: string[];
  anomalies: string[];
  internalStatus: InternalResultStatus;
  homologationStatus: HomologationStatus;
  officialHomologationNumber: string | null;
  homologationSourceEntity: string | null;
  homologationConfirmedAt: string | null;
  lastCalculatedUtc: string;
}

export interface HomologationSubmission {
  id: string;
  eventId: string;
  tenantId: string;
  ruleVersionId: string;
  layoutVersion: string;
  exportedBy: string;
  exportedAtUtc: string;
  riderCount: number;
  status: 'exported' | 'sent' | 'returned_with_pendency' | 'confirmed';
  externalReferenceCode: string | null;
  notes: string;
  csvPayload: string;
}

export interface FinancialLedgerEntry {
  id: string;
  eventId: string;
  tenantId: string;
  registrationId: string;
  type: 'payment' | 'refund';
  amountCents: number;
  providerRef: string;
  idempotencyKey: string;
  status: 'settled' | 'pending' | 'reconciled';
  createdAtUtc: string;
}

export interface CyclingEvent {
  id: string;
  tenantId: string;
  name: string;
  context: EventContext;
  modality: EventModality;
  nominalDistanceKm: number;
  dateLocal: string; // YYYY-MM-DD
  startTimeLocal: string; // HH:mm
  timezone: string; // IANA e.g. America/Sao_Paulo
  capacity: number;
  status: EventStatus;
  ruleVersionId: string;
  sanctionStatus: 'verified_official' | 'pending_entity' | 'amateur_local';
  sanctionEntity: string;
  sanctionReference: string;
  activeRouteVersionId: string | null;
  categories: string[];
  amateurFeeCents: number;
  createdAtUtc: string;
}

export interface AuditLog {
  id: string;
  tenantId: string;
  actorName: string;
  actorRole: UserRole;
  action: string;
  entityType: string;
  entityId: string;
  deviceId: string;
  reason: string;
  beforeSummary?: string;
  afterSummary?: string;
  timestampUtc: string;
}

export interface OfflineQueueItem {
  idempotencyKey: string;
  eventId: string;
  controlId: string;
  riderId: string;
  bibNumber: string;
  riderName: string;
  deviceTimestampUtc: string;
  deviceId: string;
  fiscalName: string;
  evidenceType: EvidenceRequirement;
  evidenceNote: string;
  status: 'queued' | 'synced' | 'duplicate_idempotent' | 'conflict';
  serverMessage?: string;
}

export interface QualificationItem {
  eventId: string;
  eventName: string;
  dateLocal: string;
  distanceKm: number;
  bucketKm: 200 | 300 | 400 | 600;
  substitutedFromKm?: number;
  internalStatus: InternalResultStatus;
  homologationStatus: HomologationStatus;
  officialHomologationNumber: string | null;
  sourceEntity: string | null;
}

export interface QualificationEvaluation {
  edition: 'PBP-2027' | 'SR-2026' | 'SR-2027';
  riderId: string;
  riderName: string;
  ageAtTargetDate: number;
  eligibleAge: boolean;
  windowStart: string;
  windowEnd: string;
  state: PbpQualificationState;
  completedBuckets: Array<200 | 300 | 400 | 600>;
  missingBuckets: Array<200 | 300 | 400 | 600>;
  selectedItems: QualificationItem[];
  pendingHomologationCount: number;
  justification: string;
}
