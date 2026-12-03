import { AbstractInputScheduler } from "./AbstractInputScheduler";
import { MabScheduler } from "./MabScheduler";
import { RandomScheduler } from "./RandomScheduler";
import { RoundRobinScheduler } from "./RoundRobinScheduler";
import { Ucb1Scheduler } from "./Ucb1Scheduler";
import { ThompsonScheduler } from "./ThompsonScheduler";
import { EwmaScheduler } from "./EwmaScheduler";
import { MoptScheduler } from "./MoptScheduler";
import { MattScheduler } from "./MattScheduler";
import { InputSchedulerType } from "./Types";

/**
 * Factory for creating input generator schedulers
 */
export class SchedulerFactory {
  /**
   * Creates an instance of the requested scheduler type
   *
   * @param `type` scheduler type ("mab", "random", "round-robin", "ucb1", "thompson", "ewma", "mopt", "matt")
   * @param `rngSeed` optional pseudo-random seed
   */
  public static create(
    type: InputSchedulerType | string,
    rngSeed?: string
  ): AbstractInputScheduler {
    switch (type) {
      case "random":
        return new RandomScheduler(rngSeed);
      case "round-robin":
        return new RoundRobinScheduler(rngSeed);
      case "ucb1":
        return new Ucb1Scheduler(rngSeed);
      case "thompson":
        return new ThompsonScheduler(rngSeed);
      case "ewma":
        return new EwmaScheduler(rngSeed);
      case "mopt":
        return new MoptScheduler(rngSeed);
      case "matt":
        return new MattScheduler(rngSeed);
      case "mab":
      default:
        return new MabScheduler(rngSeed);
    }
  } // fn: create
} // class: SchedulerFactory
