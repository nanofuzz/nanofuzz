import { FuzzBusyStatusMessage } from "../../fuzzer/Types";

/**
 * Render function signature returning an array of formatted strings (e.g., terminal lines).
 */
export type CardRenderer<TModel = never> = (
  model: TModel,
  width: number
) => string[];

/**
 * Modular dashboard card interface.
 * Each card maintains its own internal state, consumes status updates,
 * and renders appropriately for the output medium.
 */
export interface DashboardCard {
  readonly id: string;

  /**
   * Returns true if this card has data available to render.
   */
  isAvailable(): boolean;

  /**
   * Ingests a status update message from the fuzzer.
   *
   * @param msg The busy status update from the fuzzer
   */
  update(msg: FuzzBusyStatusMessage): void;

  /**
   * Extracts a serializable view model for this card.
   */
  extract(): unknown;

  /**
   * Returns the render function for this card.
   */
  get renderer(): CardRenderer<never>;

  /**
   * Renders the card into an array of lines for the given width.
   *
   * @param width The target display width in characters
   */
  render(width: number): string[];
}
