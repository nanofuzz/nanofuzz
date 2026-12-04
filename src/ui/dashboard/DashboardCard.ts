import type { DashboardState } from "./DashboardState";

/**
 * Render function signature returning an array of formatted strings (e.g., terminal lines).
 */
export type CardRenderer<TModel = never> = (
  model: TModel,
  width: number
) => string[];

/**
 * Modular dashboard card interface.
 * Enforces contract for data extraction and medium-appropriate rendering.
 */
export interface DashboardCard {
  readonly id: string;

  /**
   * Returns true if this card has data available to render.
   *
   * @param state The shared dashboard state
   */
  isAvailable(state: DashboardState): boolean;

  /**
   * Extracts a serializable view model from the shared dashboard state.
   *
   * @param state The shared dashboard state
   */
  extract(state: DashboardState): unknown;

  /**
   * Returns the appropriate render function for the card.
   */
  get renderer(): CardRenderer<never>;

  /**
   * Renders the card for the given state and width.
   * Encapsulates extract + renderer invocation with type-safety.
   *
   * @param state The shared dashboard state
   * @param width The target width
   */
  render(state: DashboardState, width: number): string[];
}
