import type { SqlDatabase } from "../db/database";
import { BaseRepository } from "./base-repository";
import type { RecordMetadata, RepositoryContext } from "./models";
import {
  metadata,
  nullableNumber,
  nullableText,
  number,
  text,
  type RecordDefinition,
} from "./record-codecs";

export type AlertStateFields = {
  threshold_id: string;
  threshold_version: number;
  breached: boolean;
  evaluated_through: number;
  last_crossed_date: number | null;
  last_reminder_id: string | null;
};
export type FinanceAlertState = RecordMetadata & AlertStateFields;

const definition: RecordDefinition<FinanceAlertState> = {
  table: "finance_alert_states",
  columns: [
    "threshold_id",
    "threshold_version",
    "breached",
    "evaluated_through",
    "last_crossed_date",
    "last_reminder_id",
  ],
  order: "threshold_id",
  cleared: {},
  decode: (row) => ({
    ...metadata(row),
    threshold_id: text(row, "threshold_id"),
    threshold_version: number(row, "threshold_version"),
    breached: number(row, "breached") === 1,
    evaluated_through: number(row, "evaluated_through"),
    last_crossed_date: nullableNumber(row, "last_crossed_date"),
    last_reminder_id: nullableText(row, "last_reminder_id"),
  }),
};

export class FinanceAlertStatesRepository extends BaseRepository<
  FinanceAlertState,
  AlertStateFields
> {
  constructor(db: SqlDatabase, context: RepositoryContext) {
    super(db, context, definition);
  }
}
