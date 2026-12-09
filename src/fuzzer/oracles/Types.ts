export type Judgment = "fail" /* -1 */ | "unknown" /* 0 */ | "pass" /* 1 */;
export type ValidatorJudgment = [Judgment, string?];
