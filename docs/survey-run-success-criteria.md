# Survey Run: Success Criteria

This document defines what constitutes a **successful** survey run. All criteria must be met for a run to be classified as successful.

## Success Requirements (ALL must be true)

### 1. Survey Launched
- Bot navigates to a survey URL
- Page loads with visible questions (not a login wall, not an error page, not a CAPTCHA screen)
- Confirmed by: page title contains survey text AND at least one input field, radio button, or dropdown is visible in the DOM

### 2. Questions Answered Sequentially
- Bot answers each question in order without skipping
- Confirmed by: log shows a distinct answer action per question (radio click, text fill, dropdown select)
- The "Continue" button becomes enabled after each answer
- Minimum: ALL questions on the current page are answered before clicking Continue

### 3. Multi-Page Progression
- If the survey has multiple pages, bot advances through them
- Confirmed by: URL changes OR page content changes after each Continue click
- A new set of questions appears after progression
- Bot reaches the final "Submit" or "Complete" page

### 4. Completion Signal
- Bot reaches the end state. ONE of these must appear:
  - "Thank you" / "Survey complete" / "You're all done" text on page
  - A balance/points update is visible
  - The survey URL redirects to a dashboard
- Log records a `survey_complete` event

### 5. No Manual Intervention
- Zero human actions needed from launch to completion
- Bot ran fully autonomously

### 6. Time Bound
- Entire survey completed in under **10 minutes**
- A 10-20 question survey should take 2-5 minutes at human pace
- Over 10 minutes indicates stalling (see F3)

### 7. Clean Exit
- Process exits with code 0
- Log ends with a completion summary: questions answered, time taken, final state
- No stack traces, no unhandled rejections in the last 5 lines of log

---

## Required Metrics (Log Per Run)

| Metric | Description |
|--------|-------------|
| `survey_url` | Which survey was attempted |
| `questions_total` | Count from DOM scan at start |
| `questions_answered` | Count of distinct answer actions |
| `time_to_first_answer` | Seconds from launch to first answer |
| `avg_time_per_question` | Average seconds per question |
| `total_time` | Seconds from launch to completion/termination |
| `final_state` | One of: `complete`, `crashed`, `quit_early`, `stuck_loop`, `zombie`, `partial` |
| `stuck_question_index` | (If stuck) Which question index it died at |
| `stuck_screenshot` | (If stuck) Screenshot of the page state |
| `quit_reason` | (If quit) What the LLM said before quitting |

---

## Pass/Fail Threshold for Test Runs

- **1 survey completed successfully** = infrastructure works
- **0 completed but clean failure classification** (F2/F3/F5 with clear logs) = infrastructure works, model/prompt needs tuning
- **F1 (crash) or F4 (zombie)** = infrastructure bug, must fix before retrying
- **3 consecutive runs of F3 on the same question index** = that specific question type needs a prompt/model fix
