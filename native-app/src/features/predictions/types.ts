// Future paid predictions: the contract only. No model, no odds and no
// numbers ship in the app today — see README.md in this folder.

export const PREDICTIONS_ENABLED = false;

export interface MatchPrediction {
  matchId: string;
  /** Probabilities in [0, 1]; home + draw + away = 1. */
  home: number;
  draw: number;
  away: number;
  over25: number;
  bothTeamsScore: number;
  /** Most likely exact scores, each with its real (small) probability. */
  exactScores: Array<{ home: number; away: number; probability: number }>;
  /** Why, in plain words, from the server model. */
  reasons: string[];
  modelVersion: string;
  generatedAt: string;
}

export interface PredictionProvider {
  /** Null when the user has no paid entitlement or no prediction exists. */
  getPrediction(matchId: string): Promise<MatchPrediction | null>;
  /** The model's measured past accuracy, shown before anyone pays. */
  getAccuracy(): Promise<{ matches: number; outcomeAccuracy: number; since: string } | null>;
}
