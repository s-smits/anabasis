import type { AnswerOf, Endpoint, Query, Tier } from "../models.ts";

export type Trees = "worktrees" | "directory";

export interface Reading {
  readonly repo: string;
  readonly trees: Trees;
  readonly tier: Tier;
  readonly now?: (() => number) | undefined;
}

export type Handler<Name extends Endpoint> = (reading: Reading, query: Query<Name>) => AnswerOf<Name>;

export class Unanswerable extends Error {
  readonly status: 400 | 404;
  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}
