// scripts/orchestrator_fsm.mjs — Survey Lifecycle Finite State Machine

export const STATES = {
  PREFLIGHT: "PREFLIGHT",
  AUTH_GATE: "AUTH_GATE",
  PORTAL_DASHBOARD: "PORTAL_DASHBOARD",
  SURVEY_LAUNCHING: "SURVEY_LAUNCHING",
  SURVEY_SOLVING: "SURVEY_SOLVING",
  SURVEY_SETTLING: "SURVEY_SETTLING",
  TERMINAL: "TERMINAL",
};

export const EVENTS = {
  PREFLIGHT_OK: "PREFLIGHT_OK",
  AUTH_REQUIRED: "AUTH_REQUIRED",
  AUTH_CONFIRMED: "AUTH_CONFIRMED",
  SURVEY_CLICKED: "SURVEY_CLICKED",
  SURVEY_OPENED: "SURVEY_OPENED",
  SURVEY_COMPLETED: "SURVEY_COMPLETED",
  SETTLEMENT_DONE: "SETTLEMENT_DONE",
  FATAL_ERROR: "FATAL_ERROR",
};

export class SurveyOrchestratorFSM {
  constructor(config = {}) {
    this.targetSb = config.targetSb || 5000;
    this.currentState = STATES.PREFLIGHT;
    this.activeSurvey = null;
    this.currentBalanceSb = null;
    this.history = [];
  }

  /**
   * Transition FSM state based on a lifecycle event.
   * @param {string} event
   * @param {object} context
   * @returns {string} The new state
   */
  transition(event, context = {}) {
    const prevState = this.currentState;

    if (event === EVENTS.FATAL_ERROR) {
      this.currentState = STATES.TERMINAL;
      this.history.push({ from: prevState, to: this.currentState, event, context, ts: new Date().toISOString() });
      return this.currentState;
    }

    switch (this.currentState) {
      case STATES.PREFLIGHT:
        if (event === EVENTS.PREFLIGHT_OK) {
          this.currentState = STATES.AUTH_GATE;
        } else if (event === EVENTS.FATAL_ERROR) {
          this.currentState = STATES.TERMINAL;
        }
        break;

      case STATES.AUTH_GATE:
        if (event === EVENTS.AUTH_CONFIRMED) {
          if (context.balanceSb !== undefined) this.currentBalanceSb = context.balanceSb;
          this.currentState = STATES.PORTAL_DASHBOARD;
        } else if (event === EVENTS.FATAL_ERROR) {
          this.currentState = STATES.TERMINAL;
        }
        break;

      case STATES.PORTAL_DASHBOARD:
        if (event === EVENTS.SURVEY_CLICKED) {
          this.activeSurvey = context;
          this.currentState = STATES.SURVEY_LAUNCHING;
        } else if (event === EVENTS.AUTH_REQUIRED) {
          this.currentState = STATES.AUTH_GATE;
        }
        break;

      case STATES.SURVEY_LAUNCHING:
        if (event === EVENTS.SURVEY_OPENED) {
          this.currentState = STATES.SURVEY_SOLVING;
        } else if (event === EVENTS.SURVEY_COMPLETED || event === EVENTS.SETTLEMENT_DONE) {
          this.currentState = STATES.SURVEY_SETTLING;
        }
        break;

      case STATES.SURVEY_SOLVING:
        if (event === EVENTS.SURVEY_COMPLETED) {
          this.currentState = STATES.SURVEY_SETTLING;
        }
        break;

      case STATES.SURVEY_SETTLING:
        if (event === EVENTS.SETTLEMENT_DONE) {
          if (context.newBalanceSb !== undefined) this.currentBalanceSb = context.newBalanceSb;
          this.activeSurvey = null;
          this.currentState = STATES.PORTAL_DASHBOARD;
        }
        break;

      case STATES.TERMINAL:
      default:
        break;
    }

    this.history.push({
      from: prevState,
      to: this.currentState,
      event,
      context,
      ts: new Date().toISOString(),
    });

    return this.currentState;
  }

  /**
   * Computes the next action based on current state and a snapshot of the browser/portal environment.
   * @param {object} snapshot
   * @returns {{ action: string, survey?: object, reason?: string }}
   */
  getNextAction(snapshot = {}) {
    const balance = snapshot.currentBalanceSb ?? this.currentBalanceSb ?? 0;
    if (balance >= this.targetSb) {
      return { action: "STOP_TARGET_REACHED", balance, target: this.targetSb };
    }

    switch (this.currentState) {
      case STATES.PREFLIGHT:
        return { action: "RUN_PREFLIGHT" };

      case STATES.AUTH_GATE:
        return { action: "CHECK_LOGIN" };

      case STATES.PORTAL_DASHBOARD: {
        const available = snapshot.availableSurveys || [];
        if (available.length > 0) {
          return { action: "LAUNCH_SURVEY", survey: available[0] };
        }
        return { action: "WAIT_FOR_SURVEYS", reason: "no_surveys_available" };
      }

      case STATES.SURVEY_LAUNCHING:
        return { action: "WAIT_FOR_SURVEY_LOAD" };

      case STATES.SURVEY_SOLVING:
        return { action: "SOLVE_QUESTIONNAIRE" };

      case STATES.SURVEY_SETTLING:
        return { action: "SETTLE_BALANCE" };

      case STATES.TERMINAL:
      default:
        return { action: "TERMINATE" };
    }
  }
}
