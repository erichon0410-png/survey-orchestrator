// scripts/system1_decision.mjs — System 1 Fast Decision Classifier
//
// Non-autoregressive heuristic decision engine for common survey primitives
// (Choice, Score, Noul) achieving sub-15ms decision latency based on the
// harmonized Mei Lin Chen persona.

import { singleTypedGroup, typedDecision } from "./control_answers.mjs";

export const MEI_LIN_CHEN_PERSONA = {
  name: "Eric Hong (Mei Lin Chen)",
  first_name: "Eric",
  last_name: "Hong",
  alias_name: "Mei Lin Chen",
  date_of_birth: {
    year: 1994,
    month: 4,
    month_name: "April",
    day: 10,
    formatted: "04/10/1994",
  },
  age: 32,
  gender: "Female",
  race: "Asian/Chinese (born in the US)",
  location: {
    city: "Columbus",
    state: "Ohio",
    zip: "43065",
    county: "Franklin / Delaware",
  },
  emails: {
    swagbucks: "erichong0410@gmail.com",
    surveyjunkie: "nupkill64@gmail.com",
  },
  marital_status: "Married",
  homeownership: "Homeowner (single-family home)",
  children: ["son, age 3"],
  education: "Doctorate (PhD)",
  occupation: {
    status: "Full-time employee",
    field: "Healthcare/Medical",
    role: "Physician / Doctor",
    education_industry: false,
    household_industries: ["Computer Hardware", "Engineering"],
  },
  household_income: "$125,000–$149,999/year",
  investable_assets: "$250,000 to $499,999",
  finances: {
    investable_assets: "$250,000 to $499,999",
    store_credit_cards: ["JCPenney", "American Eagle", "Macy's"],
  },
  politics: {
    registration: "Republican",
    leaning: "Somewhat conservative",
    voting: "Voted Trump 2016/2020/2024",
  },
  languages: [
    "English (very fluent)",
    "Chinese/Mandarin (spoken at home)",
  ],
  interests: [
    "Reading",
    "Watching TV",
    "Socializing with friends",
    "Dining out",
    "Exercise/Sports",
    "Travel",
    "Football",
    "Auto Racing",
  ],
  lottery: {
    habit: "Buys Ohio draw games and scratch-offs monthly",
    spend: "~$10 on draws + two $5 scratch-offs per month",
  },
  views: {
    data_center_oversight: "Supports",
    company_paid_utilities: "Supports",
    abortion: "Legal in most cases",
    religion: "Bible inspired but not literal; not particularly religious",
    firearms_at_home: "No",
    spanking: "Strongly against",
  },
  health: {
    dermatology: [
      "Acne",
      "Baldness/hair loss/alopecia",
      "Eczema",
      "Hyperhidrosis",
    ],
    neurological_disorders: [
      "Autism",
      "Migraines",
      "Multiple sclerosis",
      "Seizures",
      "Stroke",
      "Other Neurological/nervous system disorder",
    ],
    diabetes_thyroid: ["Type 1 diabetes"],
    household_illnesses: ["High Cholesterol", "Hypertension"],
  },
  automotive: {
    owns_motorcycle: false,
    vehicles_owned: ["Automobile/truck/van"],
    purchase_decision_maker: "Contribute equally in automotive decisions",
  },
  technology: {
    smartphone_usage: "Business and Personal",
    connected_devices: [
      "Desktop PC",
      "Regular laptop without touch screen",
      "Smartphone",
      "Tablet",
    ],
    wearables: ["Apple AirPods"],
  },
  lifestyle: {
    fast_food_frequency: "1 to 3 times per week",
    delivery_services: ["DoorDash"],
    sports_watched_regularly: ["Football", "Auto Racing"],
    international_airlines_12mo: ["Air Canada", "China Airlines"],
  },
  media: {
    tv_channels: ["NBC", "CBS"],
    streaming_services: ["Netflix", "Amazon Prime Video"],
    music_streaming_regular: ["Spotify"],
    music_streaming_paid: ["Spotify"],
    movie_theater_frequency: "1 time per month (once a month)",
    owned_subscriptions_devices: [
      "Video Streaming Services",
      "Paid Music Streaming Services",
      "Smart Phone",
      "Tablet computer",
      "Robot vacuum",
      "Video game console",
    ],
    tv_hours_per_week: "5 hours or less",
    radio_hours_per_week: "5 hours or less",
    movie_genres: ["Action", "Animated"],
  },
};

/**
 * Normalizes input options into a structured list of { index, label, lower, raw }.
 *
 * @param {Array<string|Object>} options
 * @returns {Array<{ index: number, label: string, lower: string, raw: any }>}
 */
function normalizeOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.map((opt, idx) => {
    let label = "";
    if (typeof opt === "string") {
      label = opt;
    } else if (opt && typeof opt === "object") {
      label = opt.label || opt.text || opt.value || "";
    }
    return {
      index: idx,
      raw: opt,
      label: label.trim(),
      lower: label.trim().toLowerCase(),
    };
  });
}

/**
 * Constructs a structured decision object that supports both object field access
 * and string comparison.
 */
function makeDecision(choice, index, confidence, reason, type = "choice") {
  return {
    choice,
    index,
    confidence,
    reason,
    type,
    toString() {
      return this.choice;
    },
    valueOf() {
      return this.choice;
    },
    [Symbol.toPrimitive](hint) {
      if (hint === "number") return this.index;
      return this.choice;
    },
  };
}

/**
 * Helper to parse income range or bounds from a label string.
 */
function parseIncomeRange(label) {
  const clean = label.replace(/[$,]/g, "").toLowerCase();
  const plusMatch = clean.match(/(\d+)\s*(?:\+|and\s*more|or\s*more|and\s*above|over)/);
  if (plusMatch) {
    let min = parseInt(plusMatch[1], 10);
    if (min < 1000) min *= 1000;
    return { min, max: Infinity, width: Infinity };
  }

  const underMatch = clean.match(/(?:under|less\s*than|below)\s*(\d+)/);
  if (underMatch) {
    let max = parseInt(underMatch[1], 10);
    if (max < 1000) max *= 1000;
    return { min: 0, max, width: max };
  }

  const rangeMatch = clean.match(/(\d+)\s*(?:[-–—]|to)\s*(\d+)/);
  if (rangeMatch) {
    let min = parseInt(rangeMatch[1], 10);
    let max = parseInt(rangeMatch[2], 10);
    if (min < 1000) min *= 1000;
    if (max < 1000) max *= 1000;
    return { min, max, width: max - min };
  }

  const kRange = clean.match(/(\d+)k\s*(?:[-–—]|to)\s*(\d+)k/);
  if (kRange) {
    const min = parseInt(kRange[1], 10) * 1000;
    const max = parseInt(kRange[2], 10) * 1000;
    return { min, max, width: max - min };
  }

  return null;
}

/**
 * Decides standard demographic and categorical multi-choice questions.
 *
 * @param {string} questionText
 * @param {Array<string|Object>} options
 * @param {Object} [persona=MEI_LIN_CHEN_PERSONA]
 * @returns {Object|null}
 */
export function decideChoice(questionText, options, persona = MEI_LIN_CHEN_PERSONA) {
  const normOpts = normalizeOptions(options);
  if (normOpts.length === 0) return null;

  const q = (questionText || "").trim();
  const qLower = q.toLowerCase();

  // 1. GENDER
  const isGenderQ = /\b(gender|sex\b|identify\s*as)\b/i.test(qLower);
  const hasMaleOpt = normOpts.some((o) => /\b(male|man|boy)\b/i.test(o.label));
  const hasFemaleOpt = normOpts.some((o) => /\b(female|woman|girl)\b/i.test(o.label));

  if (isGenderQ || (hasMaleOpt && hasFemaleOpt)) {
    const isMember2 = /\b(member\s*2|spouse|husband|partner)\b/i.test(qLower);
    const isMember3 = /\b(member\s*3|child|son)\b/i.test(qLower);
    const isMaleTarget = isMember2 || isMember3;

    if (isMaleTarget) {
      const maleFound = normOpts.find((o) => /\b(man\/boy|man|boy|male)\b/i.test(o.label) && !/\b(woman|girl|female)\b/i.test(o.label)) ||
                        normOpts.find((o) => /man\/boy/i.test(o.label));
      if (maleFound) {
        return makeDecision(maleFound.label, maleFound.index, 0.98, `Matched male family member: ${maleFound.label}`, "choice");
      }
    }

    const targetGender = persona.gender || "Female";
    const found = normOpts.find((o) =>
      new RegExp(`^${targetGender}$`, "i").test(o.label) ||
      /\bfemale\b/i.test(o.label) ||
      /^woman$/i.test(o.label) ||
      /woman\/girl/i.test(o.label)
    );
    if (found) {
      return makeDecision(found.label, found.index, 0.98, `Matched gender: ${found.label}`, "choice");
    }
  }

  // 2. AGE & BIRTH YEAR
  const isBirthYearQ = /\b(birth\s*year|year\s*(?:of\s*)?birth|year.*born|born\s*in)\b/i.test(qLower);
  const allYearOpts = normOpts.filter((o) => /^\b(19\d\d|20\d\d)\b/.test(o.label));

  if (isBirthYearQ || (allYearOpts.length >= 2 && allYearOpts.length === normOpts.length)) {
    const targetYear = persona.date_of_birth?.year || 1994;
    const exact = normOpts.find((o) => o.label.includes(String(targetYear)));
    if (exact) {
      return makeDecision(exact.label, exact.index, 0.98, `Matched birth year: ${exact.label}`, "choice");
    }
    const rangeOpt = normOpts.find((o) => {
      const match = o.label.match(/(\d{4})\s*(?:[-–—]|to)\s*(\d{4})/);
      if (match) {
        const min = parseInt(match[1], 10);
        const max = parseInt(match[2], 10);
        return min <= targetYear && targetYear <= max;
      }
      return false;
    });
    if (rangeOpt) {
      return makeDecision(rangeOpt.label, rangeOpt.index, 0.94, `Matched birth year range: ${rangeOpt.label}`, "choice");
    }
  }

  const isAgeQ = /\b(age\b|how old)\b/i.test(qLower);
  const allNumericAgeOpts = normOpts.filter((o) => /^\d{1,2}$/.test(o.label));

  if (isAgeQ || allNumericAgeOpts.length >= 2) {
    const targetAge = persona.age || 32;
    const exact = normOpts.find((o) =>
      new RegExp(`^0?${targetAge}$|^${targetAge}\\s*(years?|years?\\s*old)?$`, "i").test(o.label)
    );
    if (exact) {
      return makeDecision(exact.label, exact.index, 0.98, `Matched age: ${exact.label}`, "choice");
    }

    const rangeOpt = normOpts.find((o) => {
      const match = o.label.match(/\b(\d{1,2})\s*(?:[-–—]|to)\s*(\d{1,2})\b/);
      if (match) {
        const min = parseInt(match[1], 10);
        const max = parseInt(match[2], 10);
        return min <= targetAge && targetAge <= max;
      }
      return false;
    });
    if (rangeOpt) {
      return makeDecision(rangeOpt.label, rangeOpt.index, 0.94, `Matched age range: ${rangeOpt.label}`, "choice");
    }
  }

  // 2.2 BIRTH MONTH
  const isMonthQ = /\b(month.*born|birth\s*month|which\s*month)\b/i.test(qLower) || normOpts.some((o) => /^january|february|march|april$/i.test(o.label));
  if (isMonthQ) {
    const targetMonthName = persona.date_of_birth?.month_name || "April";
    const targetMonthNum = persona.date_of_birth?.month || 4;
    const monthFound = normOpts.find((o) =>
      new RegExp(`^${targetMonthName}$`, "i").test(o.label) ||
      new RegExp(`^0?${targetMonthNum}$`).test(o.label) ||
      new RegExp(`^0?${targetMonthNum}\\s*-\\s*${targetMonthName}`, "i").test(o.label)
    );
    if (monthFound) {
      return makeDecision(monthFound.label, monthFound.index, 0.99, `Matched birth month: ${monthFound.label}`, "choice");
    }
  }

  // 2.3 BIRTH DAY
  const isDayQ = /\b(day.*born|birth\s*day|day\s*of\s*(?:the\s*)?month)\b/i.test(qLower);
  if (isDayQ) {
    const targetDay = persona.date_of_birth?.day || 10;
    const dayFound = normOpts.find((o) => new RegExp(`^0?${targetDay}$`).test(o.label));
    if (dayFound) {
      return makeDecision(dayFound.label, dayFound.index, 0.99, `Matched birth day: ${dayFound.label}`, "choice");
    }
  }

  // 2.5 COUNTRY / NATION
  const isCountryQ = /\b(country|nation|where do you live|residence country)\b/i.test(qLower);
  const targetCountry = persona.location?.country || "United States";
  const countryFound = normOpts.find((o) =>
    new RegExp(`^${targetCountry}$`, "i").test(o.label) ||
    new RegExp(`\\b${targetCountry}\\b`, "i").test(o.label) ||
    /^usa?$|^u\.s\.a?\.?$/i.test(o.label)
  );
  if ((isCountryQ || countryFound) && countryFound && (isCountryQ || normOpts.some((o) => /canada|united kingdom|mexico/i.test(o.label)))) {
    return makeDecision(countryFound.label, countryFound.index, 0.99, `Matched country: ${countryFound.label}`, "choice");
  }

  // 3. STATE / CITY / ZIP
  const isStateQ = /\b(state|province|which state)\b/i.test(qLower);
  const targetState = persona.location?.state || "Ohio";
  const stateFound = normOpts.find((o) =>
    new RegExp(`^${targetState}$`, "i").test(o.label) ||
    new RegExp(`\\b${targetState}\\b`, "i").test(o.label) ||
    /^oh$/i.test(o.label)
  );
  if (isStateQ && stateFound) {
    return makeDecision(stateFound.label, stateFound.index, 0.98, `Matched state: ${stateFound.label}`, "choice");
  }

  const isCityQ = /\b(city|town|municipality)\b/i.test(qLower);
  const targetCity = persona.location?.city || "Columbus";
  const cityFound = normOpts.find((o) =>
    new RegExp(`^${targetCity}$`, "i").test(o.label) ||
    new RegExp(`\\b${targetCity}\\b`, "i").test(o.label)
  );
  if ((isCityQ || cityFound) && cityFound) {
    return makeDecision(cityFound.label, cityFound.index, 0.98, `Matched city: ${cityFound.label}`, "choice");
  }

  const isZipQ = /\b(zip|postal\s*code)\b/i.test(qLower);
  const targetZip = persona.location?.zip || "43065";
  const zipFound = normOpts.find((o) => o.label.includes(targetZip));
  if ((isZipQ || zipFound) && zipFound) {
    return makeDecision(zipFound.label, zipFound.index, 0.98, `Matched ZIP: ${zipFound.label}`, "choice");
  }

  if (!isStateQ && stateFound && normOpts.some((o) => /california|texas|florida|new york/i.test(o.label))) {
    return makeDecision(stateFound.label, stateFound.index, 0.98, `Matched state: ${stateFound.label}`, "choice");
  }

  // 4. ETHNICITY / RACE
  const isEthQ = /\b(race|ethnicity|ethnic|background|heritage|ancestry|origin)\b/i.test(qLower);
  const hasEthOpts = normOpts.some((o) => /asian|caucasian|hispanic|african|chinese|japanese/i.test(o.label));

  if (isEthQ || hasEthOpts) {
    // Priority order: Chinese -> Asian/Pacific Islander -> Asian American / Asian
    const chinese = normOpts.find((o) => /\bchinese\b/i.test(o.label));
    if (chinese) {
      return makeDecision(chinese.label, chinese.index, 0.98, `Matched ethnicity: ${chinese.label}`, "choice");
    }

    const asianPi = normOpts.find((o) => /asian\s*\/?\s*pacific\s*islander/i.test(o.label));
    if (asianPi) {
      return makeDecision(asianPi.label, asianPi.index, 0.96, `Matched ethnicity: ${asianPi.label}`, "choice");
    }

    const asian = normOpts.find((o) => /\basian\b/i.test(o.label));
    if (asian) {
      return makeDecision(asian.label, asian.index, 0.95, `Matched ethnicity: ${asian.label}`, "choice");
    }
  }

  // 5. EDUCATION
  const isEduQ = /\b(education|highest level|degree|schooling|highest grade)\b/i.test(qLower);
  const hasEduOpts = normOpts.some((o) => /bachelor|master|doctorate|ph\.?d|high school/i.test(o.label));

  if (isEduQ || hasEduOpts) {
    // Priority: Doctorate/PhD -> Graduate/Professional -> Master's
    const doctorate = normOpts.find((o) => /doctorate|doctoral|\bph\.?d\b/i.test(o.label));
    if (doctorate) {
      return makeDecision(doctorate.label, doctorate.index, 0.98, `Matched education: ${doctorate.label}`, "choice");
    }

    const gradProf = normOpts.find((o) =>
      /graduate\s*(?:\/|\s*and\s*|\s*or\s*)\s*professional|post-graduate|advanced degree/i.test(o.label)
    );
    if (gradProf) {
      return makeDecision(gradProf.label, gradProf.index, 0.95, `Matched education: ${gradProf.label}`, "choice");
    }
  }

  // 5.5 STUDENT STATUS
  const isStudentQ = /\b(currently a student|enrolled in school|attending school|student status)\b/i.test(qLower);
  if (isStudentQ) {
    const noStudent = normOpts.find((o) => /^no$|^not a student$|not currently enrolled/i.test(o.label));
    if (noStudent) {
      return makeDecision(noStudent.label, noStudent.index, 0.96, `Matched non-student: ${noStudent.label}`, "choice");
    }
  }

  // 6. EMPLOYMENT
  const isEmpQ = /\b(employment|work status|currently employed|occupational|work situation)\b/i.test(qLower);
  const hasEmpOpts = normOpts.some((o) => /full-time|part-time|unemployed|retired/i.test(o.label));

  if (isEmpQ || hasEmpOpts) {
    const fullTime = normOpts.find((o) =>
      /employed\s*full-time|full-time\s*employee|^full-time$|working\s*full-time|35\+\s*hours|working\s*for\s*pay|^employed$/i.test(o.label)
    );
    if (fullTime) {
      return makeDecision(fullTime.label, fullTime.index, 0.96, `Matched employment: ${fullTime.label}`, "choice");
    }
  }

  // 7. MARITAL STATUS
  const isMarQ = /\b(marital|relationship status|are you married)\b/i.test(qLower);
  const hasMarOpts = normOpts.some((o) => /single|married|divorced|widowed/i.test(o.label));

  if (isMarQ || hasMarOpts) {
    const married = normOpts.find((o) => /^married$|currently married|married or domestic/i.test(o.label));
    if (married) {
      return makeDecision(married.label, married.index, 0.98, `Matched marital status: ${married.label}`, "choice");
    }
  }

  // 8. HOUSEHOLD INCOME
  const isAssetQ = /\b(investable|assets?|liquid|portfolio|net\s*worth)\b/i.test(qLower);
  const isIncQ = !isAssetQ && /\b(income|salary|earnings)\b/i.test(qLower);
  const hasIncOpts = !isAssetQ && normOpts.some((o) => parseIncomeRange(o.label) !== null);

  if (isIncQ || hasIncOpts) {
    const targetIncome = 135000; // Persona is $125,000–$149,999

    // Check for exact matching brackets
    const exact125k = normOpts.find((o) =>
      /\$125,?000\s*(?:–|-|to)\s*\$149,?999/i.test(o.label) ||
      /\$125k\s*-\s*\$150k/i.test(o.label)
    );
    if (exact125k) {
      return makeDecision(exact125k.label, exact125k.index, 0.98, `Matched income bracket: ${exact125k.label}`, "choice");
    }

    // Match ranges encompassing targetIncome, selecting the tightest (smallest width)
    const matchingRanges = [];
    for (const opt of normOpts) {
      const parsed = parseIncomeRange(opt.label);
      if (parsed && parsed.min <= targetIncome && targetIncome <= parsed.max) {
        matchingRanges.push({ opt, parsed });
      }
    }

    if (matchingRanges.length > 0) {
      matchingRanges.sort((a, b) => a.parsed.width - b.parsed.width);
      const best = matchingRanges[0].opt;
      return makeDecision(best.label, best.index, 0.95, `Matched income range: ${best.label}`, "choice");
    }
  }

  // 9. POLITICS & CANDIDATES
  const isPoliticsQ = /\b(political\s*party|which\s*party|party\s*affiliation|politics|leaning|economy.*party|trust\s*more)\b/i.test(qLower);
  const isCandidateQ = /\b(vote\s*for|support\s*for|election|governor|senat(?:e|or)|president|trump)\b/i.test(qLower);
  const hasPartyOpts = normOpts.some((o) => /republican|democrat/i.test(o.label));

  if (isPoliticsQ || isCandidateQ || hasPartyOpts) {
    if (/\btrump\b/i.test(qLower) && normOpts.some((o) => /favorable|unfavorable/i.test(o.label))) {
      const fav = normOpts.find((o) => /somewhat favorable/i.test(o.label)) ||
                  normOpts.find((o) => /^favorable$/i.test(o.label)) ||
                  normOpts.find((o) => /very favorable/i.test(o.label));
      if (fav) {
        return makeDecision(fav.label, fav.index, 0.95, `Matched Trump favorability: ${fav.label}`, "choice");
      }
    }

    if (persona.politics?.registration === "Republican" || /republican/i.test(persona.politics?.leaning || "")) {
      const repOpt = normOpts.find((o) => /\brepublican\b/i.test(o.label) || /\(r\)/i.test(o.label));
      if (repOpt) {
        return makeDecision(repOpt.label, repOpt.index, 0.95, `Matched Republican candidate/party: ${repOpt.label}`, "choice");
      }
    }
  }

  // 10. MEDIA & TV SHOWS
  const isMediaQ = /\b(watched|shows?|series|episodes?|television|tv\s*shows?|broadcast)\b/i.test(qLower);
  if (isMediaQ) {
    const mainstreamShows = [
      /\bncis\b(?!\s*ny)/i,
      /\bfbi\b(?!\s*cia)/i,
      /\btracker\b/i,
      /\belsbeth\b/i,
      /\bfire\s*country\b/i,
      /\bgeorgie\s*(&|and)\s*mandy\b/i,
      /\bfriends\b/i,
      /\bthe\s*office\b/i,
      /\blaw\s*(&|and)\s*order\b/i,
      /\bgrey'?s\s*anatomy\b/i,
      /\byellowstone\b/i,
    ];
    for (const pat of mainstreamShows) {
      const match = normOpts.find((o) => pat.test(o.label) && !/none of the above|not applicable/i.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched mainstream TV show: ${match.label}`, "choice");
      }
    }
    const viable = normOpts.find((o) => !/none of the above|^none$|not applicable|don'?t know|haven'?t watched|other/i.test(o.label));
    if (viable) {
      return makeDecision(viable.label, viable.index, 0.90, `Selected active media option: ${viable.label}`, "choice");
    }
  }

  // 10b. TV CHANNELS & BROADCAST NETWORKS
  const isTvChannelQ = /\b(tv\s*channels?|television\s*channels?|networks?\s*(?:do\s*you\s*)?watch|watch.*channels?)\b/i.test(qLower);
  if (isTvChannelQ) {
    const favoriteChannels = (persona.media?.tv_channels || ["NBC", "CBS"]).map((c) => new RegExp(`\\b${c}\\b`, "i"));
    for (const pat of favoriteChannels) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched favorite TV channel: ${match.label}`, "choice");
      }
    }
  }

  // 10c. MOVIE THEATER ATTENDANCE FREQUENCY
  const isMovieTheaterQ = /\b(movie\s*theater|cinema|see\s*movies\s*in|go\s*to\s*the\s*movies)\b/i.test(qLower);
  if (isMovieTheaterQ) {
    const match = normOpts.find((o) => /\b(1\s*time\s*per\s*month|once\s*a\s*month|1\s*time\s*a\s*month|monthly|1-2\s*times\s*a\s*month)\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched movie theater frequency: ${match.label}`, "choice");
    }
  }

  // 10d. MUSIC STREAMING SERVICES
  const isMusicStreamingQ = /\b(music\s*streaming|music\s*service|listen\s*to\s*music)\b/i.test(qLower);
  if (isMusicStreamingQ) {
    const match = normOpts.find((o) => /\bspotify\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched music streaming: ${match.label}`, "choice");
    }
  }

  // 10e. TV & RADIO HOURS PER WEEK
  const isTvHoursQ = /\b(hours\s*of\s*(?:television|tv)|television.*hours|tv.*hours|watch.*hours.*tv)\b/i.test(qLower);
  if (isTvHoursQ) {
    const match = normOpts.find((o) => /\b(5\s*hours\s*or\s*less|less\s*than\s*5|0\s*-\s*5|under\s*5)\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched TV hours: ${match.label}`, "choice");
    }
  }

  const isRadioHoursQ = /\b(hours\s*of\s*radio|radio.*hours|listen.*hours.*radio)\b/i.test(qLower);
  if (isRadioHoursQ) {
    const match = normOpts.find((o) => /\b(5\s*hours\s*or\s*less|less\s*than\s*5|0\s*-\s*5|under\s*5)\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched radio hours: ${match.label}`, "choice");
    }
  }

  // 10f. MOVIE GENRES
  const isMovieGenreQ = /\b(kinds\s*of\s*movies|movie\s*genres?|types\s*of\s*movies)\b/i.test(qLower);
  if (isMovieGenreQ) {
    const match = normOpts.find((o) => /\b(action|animated|animation)\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched preferred movie genre: ${match.label}`, "choice");
    }
  }

  // 11. STREAMING SERVICES & SUBSCRIPTIONS
  const isStreamingQ = /\b(streaming|subscription|video\s*on\s*demand|watch\s*movies|music\s*service)\b/i.test(qLower);
  if (isStreamingQ) {
    const targetStreaming = (persona.media?.streaming_services || ["Netflix", "Amazon Prime Video"]).map((s) => new RegExp(`\\b${s.replace(/\s+/g, "\\s*")}\\b`, "i"));
    for (const pat of targetStreaming) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched persona streaming service: ${match.label}`, "choice");
      }
    }
    const popularStreaming = [
      /\bnetflix\b/i,
      /\bprime\s*video|amazon\s*prime\b/i,
      /\bhulu\b/i,
      /\bdisney\+?|disney\s*plus\b/i,
      /\byoutube\s*(?:premium|tv)\b/i,
      /\bmax\b|\bhbo\b/i,
      /\bspotify\b/i,
      /\bapple\s*(?:tv|music)\b/i,
    ];
    for (const pat of popularStreaming) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched streaming service: ${match.label}`, "choice");
      }
    }
    const viable = normOpts.find((o) => !/none of the above|^none$|not applicable|don'?t use|other/i.test(o.label));
    if (viable) {
      return makeDecision(viable.label, viable.index, 0.90, `Selected active streaming service: ${viable.label}`, "choice");
    }
  }

  // 12. CONSUMER DEVICES & TECHNOLOGY
  const isDeviceQ = !/\b(wearable|tracker)\b/i.test(qLower) && /\b(devices?|smartphone|tablet|laptop|computer|electronics?|smart\s*tv)\b/i.test(qLower);
  if (isDeviceQ) {
    const popularDevices = [
      /\bdesktop\s*(?:pc)?\b/i,
      /\blaptop|notebook\b/i,
      /\bsmartphone|iphone|android|smart\s*phone\b/i,
      /\btablet|ipad\b/i,
      /\bvideo\s*game\s*console|gaming\s*console\b/i,
      /\brobot\s*vacuum\b/i,
      /\bsmart\s*tv\b/i,
    ];
    for (const pat of popularDevices) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched consumer device: ${match.label}`, "choice");
      }
    }
    const viable = normOpts.find((o) => !/none of the above|^none$|not applicable|other/i.test(o.label));
    if (viable) {
      return makeDecision(viable.label, viable.index, 0.90, `Selected owned device: ${viable.label}`, "choice");
    }
  }

  // 13. RETAIL & GROCERY STORES
  const isRetailQ = !/\bcredit\s*cards?\b/i.test(qLower) && /\b(stores?|retail|supermarket|grocer\w*|where\s*do\s*you\s*(?:shop|buy))\b/i.test(qLower);
  if (isRetailQ) {
    const popularStores = [
      /\btarget\b/i,
      /\bamazon\b/i,
      /\bkroger\b/i,
      /\bwalmart\b/i,
      /\bcostco\b/i,
      /\bwhole\s*foods\b/i,
    ];
    for (const pat of popularStores) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched retail/grocery: ${match.label}`, "choice");
      }
    }
    const viable = normOpts.find((o) => !/none of the above|^none$|not applicable|other/i.test(o.label));
    if (viable) {
      return makeDecision(viable.label, viable.index, 0.90, `Selected active retailer: ${viable.label}`, "choice");
    }
  }

  // 14. MOBILE WIRELESS CARRIER
  const isCarrierQ = /\b(wireless|carrier|cellular|mobile\s*provider|cell\s*phone\s*service)\b/i.test(qLower);
  if (isCarrierQ) {
    const popularCarriers = [
      /\bverizon\b/i,
      /\bat&t\b/i,
      /\bt-mobile\b/i,
    ];
    for (const pat of popularCarriers) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched wireless carrier: ${match.label}`, "choice");
      }
    }
  }

  // 15. INDUSTRY / CONFLICT-OF-INTEREST EXCLUSION
  const isWorkOrIndustryQ = /\b(work|employed|employment|industry|industries|field of work|types? of companies|occupation)\b/i.test(qLower);
  const hasConflictFields = normOpts.some((o) =>
    /\b(marketing|market research|advertising|public relations|\bpr\b|journalism|broadcasting|media\b|market research company)\b/i.test(o.label)
  );
  const qMentionsConflict = /\b(marketing|market research|advertising|public relations|media)\b/i.test(qLower);

  if (isWorkOrIndustryQ || hasConflictFields || qMentionsConflict) {
    if (hasConflictFields || qMentionsConflict) {
      // Yes/No conflict screener: always "No"
      const hasYesNo = normOpts.some(o => /^yes$/i.test(o.label)) && normOpts.some(o => /^no$/i.test(o.label));
      if (hasYesNo) {
        const noOpt = normOpts.find(o => /^no$/i.test(o.label));
        if (noOpt) {
          return makeDecision(noOpt.label, noOpt.index, 0.99, "Avoided industry conflict trap: No", "choice");
        }
      }
      // "None of the above" / "Neither" trap
      const noneOpt = normOpts.find((o) => /\bnone of the above\b|^none$|^neither$|\bnot applicable\b/i.test(o.label));
      if (noneOpt) {
        return makeDecision(noneOpt.label, noneOpt.index, 0.99, "Avoided industry conflict trap: None of the above", "choice");
      }
    }

    const personaIndustry = [
      /\b(healthcare|health care|hospital|medical)\b/i,
      /\b(pharmaceutical|biotech|clinical research|life sciences)\b/i,
      /\b(information technology|software|technology|science|research)\b/i,
    ];
    for (const pat of personaIndustry) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.95, `Matched persona industry: ${match.label}`, "choice");
      }
    }
  }

  // 16. VACATION & TRAVEL
  const isVacationQ = /\b(vacation|leisure trip|travel|flights?|hotel|holiday)\b/i.test(qLower);
  if (isVacationQ) {
    const isSpendQ = /\b(spend|spent|cost|budget|expenses?|dollar|amount|how much.*vacation)\b/i.test(qLower);
    if (isSpendQ) {
      const spendMatch = normOpts.find((o) => /\b(3,?000|4,?000|5,?000|7,?500)\b/i.test(o.label));
      if (spendMatch) {
        return makeDecision(spendMatch.label, spendMatch.index, 0.95, `Matched vacation spend: ${spendMatch.label}`, "choice");
      }
    }
    const freqMatch = normOpts.find((o) => /\b(2\s*(?:to|-)\s*3|2|3|1\s*(?:to|-)\s*2|several|frequently|once or twice)\b/i.test(o.label));
    if (freqMatch) {
      return makeDecision(freqMatch.label, freqMatch.index, 0.92, `Selected vacation frequency: ${freqMatch.label}`, "choice");
    }
    const yesMatch = normOpts.find((o) => /^yes\b|planning/i.test(o.label));
    if (yesMatch) {
      return makeDecision(yesMatch.label, yesMatch.index, 0.95, `Planning vacation: ${yesMatch.label}`, "choice");
    }
  }
  // 17. HOUSEHOLD SIZE & CHILDREN
  const isHhSizeQ = /\b(how many people.*household|household.*(?:size|how many|number)|people live in your household|total.*household)\b/i.test(qLower);
  if (isHhSizeQ) {
    const exact = normOpts.find((o) => /^0?3$|^3\s*(people|persons?)?$/i.test(o.label) || /\bthree\b/i.test(o.label));
    if (exact) {
      return makeDecision(exact.label, exact.index, 0.98, `Matched household size: ${exact.label}`, "choice");
    }
    const rangeOpt = normOpts.find((o) => /\b(3\s*[-–—]\s*[45]|3\s*or\s*more)\b/i.test(o.label));
    if (rangeOpt) {
      return makeDecision(rangeOpt.label, rangeOpt.index, 0.94, `Matched household size range: ${rangeOpt.label}`, "choice");
    }
  }

  const isChildrenCountQ = /\b(how many children|children.*(?:in|under)|number of children)\b/i.test(qLower);
  if (isChildrenCountQ) {
    const exact = normOpts.find((o) => /^0?1$|^1\s*(child|children)?$/i.test(o.label) || /\bone\b/i.test(o.label));
    if (exact) {
      return makeDecision(exact.label, exact.index, 0.98, `Matched children count: ${exact.label}`, "choice");
    }
  }

  // 18. STORE BRANDED CREDIT CARDS
  const isStoreCardQ = /\b(store\s*branded|retail\s*credit\s*card|store\s*card)\b/i.test(qLower) ||
    (/\bcredit\s*cards?\b/i.test(qLower) && normOpts.some(o => /\b(jcpenney|macy|american\s*eagle)\b/i.test(o.label)));
  if (isStoreCardQ) {
    const storeCards = (persona.finances?.store_credit_cards || ["JCPenney", "American Eagle", "Macy's"]).map(
      (c) => new RegExp(`\\b${c.replace(/'/g, "'?").replace(/\\s+/g, "\\s*")}\\b`, "i")
    );
    for (const pat of storeCards) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched store credit card: ${match.label}`, "choice");
      }
    }
  }

  // 19. INVESTABLE ASSETS
  const isInvestableQ = /\b(investable\s*assets?|liquid\s*(?:investments?|assets?))\b/i.test(qLower);
  if (isInvestableQ) {
    const match = normOpts.find((o) => /\b(250,?000\s*(?:[-–—]|to)\s*499,?999|250k\s*(?:[-–—]|to)\s*500k)\b/i.test(o.label)) ||
                  normOpts.find((o) => /250,?000/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched investable assets: ${match.label}`, "choice");
    }
  }

  // 20. SMARTPHONE USAGE
  const isPhoneUseQ = /\b(use\s*a\s*smart\s*phone|smartphone\s*usage|how\s*do\s*you\s*use\s*your\s*smart\s*phone)\b/i.test(qLower);
  if (isPhoneUseQ) {
    const match = normOpts.find((o) => /\bboth\b|\bbusiness\s*and\s*personal\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched smartphone usage: ${match.label}`, "choice");
    }
  }

  // 21. DEVICES REGULARLY USED WITH INTERNET
  const isConnectedDeviceQ = /\b(devices?.*regularly\s*use.*internet|internet\s*connection.*devices?)\b/i.test(qLower);
  if (isConnectedDeviceQ) {
    const targetDevices = [
      /\bdesktop\s*(?:pc)?\b/i,
      /\bregular\s*laptop|laptop\s*w\/out\s*touch|laptop\s*without\s*touch\b/i,
      /\bsmartphone|smart\s*phone\b/i,
      /\btablet\b/i,
    ];
    for (const pat of targetDevices) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched internet device: ${match.label}`, "choice");
      }
    }
  }

  // 22. WEARABLE TRACKERS & DEVICES
  const isWearableQ = /\b(wearable\s*trackers?|wearable\s*devices?)\b/i.test(qLower);
  if (isWearableQ) {
    const match = normOpts.find((o) => /\bapple\s*airpods?|airpods?\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched wearable tracker: ${match.label}`, "choice");
    }
  }

  // 23. FAST FOOD FREQUENCY
  const isFastFoodQ = /\b(fast\s*food|quick\s*service\s*restaurant|qsr)\b/i.test(qLower);
  if (isFastFoodQ) {
    const match = normOpts.find((o) => /\b(1\s*(?:to|-)\s*3\s*times?|one\s*to\s*three\s*times?)\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched fast food frequency: ${match.label}`, "choice");
    }
  }

  // 24. HEALTH & MEDICAL CONDITIONS (Dermatology, Neurological, Diabetes, Household)
  const isDermQ = /\b(dermatology|skin\s*conditions?)\b/i.test(qLower);
  if (isDermQ) {
    const dermPats = [/\bacne\b/i, /\bbaldness|hair\s*loss|alopecia\b/i, /\beczema\b/i, /\bhyperhidrosis\b/i];
    for (const pat of dermPats) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched dermatology condition: ${match.label}`, "choice");
      }
    }
  }

  const isDiabetesQ = /\b(diabetes|thyroid|obesity)\b/i.test(qLower);
  if (isDiabetesQ) {
    const match = normOpts.find((o) => /\btype\s*1\s*diabetes\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched diabetes/thyroid condition: ${match.label}`, "choice");
    }
  }

  const isNeuroQ = /\b(neurological|nervous\s*system|migraines?|multiple\s*sclerosis|\bms\b|seizures?|stroke|autism)\b/i.test(qLower);
  if (isNeuroQ) {
    const neuroPats = [/\bautism\b/i, /\bmigraines?\b/i, /\bmultiple\s*sclerosis|\bms\b/i, /\bseizures?\b/i, /\bstroke\b/i, /\bother\b/i];
    for (const pat of neuroPats) {
      const match = normOpts.find((o) => pat.test(o.label));
      if (match) {
        return makeDecision(match.label, match.index, 0.98, `Matched neurological condition: ${match.label}`, "choice");
      }
    }
  }

  const isHhIllnessQ = /\b(else\s*in\s*your\s*household|anyone\s*else.*household.*(?:diagnosed|illness|condition))\b/i.test(qLower);
  if (isHhIllnessQ) {
    const match = normOpts.find((o) => /\bhigh\s*cholesterol\b/i.test(o.label)) ||
                  normOpts.find((o) => /\bhypertension\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched household condition: ${match.label}`, "choice");
    }
    const noneMatch = normOpts.find((o) => /^none\b|none of the above/i.test(o.label));
    if (noneMatch) {
      return makeDecision(noneMatch.label, noneMatch.index, 0.95, `Matched household condition: None`, "choice");
    }
  }

  // 25. AUTOMOTIVE DECISIONS & VEHICLES OWNED
  const isAutoDmQ = /\b(automotive|vehicles?)\b/i.test(qLower) && /\b(decision\s*maker|primary\s*decision)\b/i.test(qLower);
  if (isAutoDmQ) {
    const match = normOpts.find((o) => /\bcontribute\s*equally|equally|share\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched automotive decision maker: ${match.label}`, "choice");
    }
  }

  const isVehiclesOwnedQ = /\b(currently\s*own.*household|own\s*in\s*your\s*household)\b/i.test(qLower) && normOpts.some(o => /\b(automobile|truck|van|car)\b/i.test(o.label));
  if (isVehiclesOwnedQ) {
    const match = normOpts.find((o) => /\bautomobile\/truck\/van|automobile|car|truck\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched owned vehicle: ${match.label}`, "choice");
    }
  }

  // 26. INTERNATIONAL AIRLINES
  const isAirlinesQ = /\b(international\s*airlines?|airlines?.*(?:flown|past\s*12|last\s*12))\b/i.test(qLower);
  if (isAirlinesQ) {
    const match = normOpts.find((o) => /\bair\s*canada\b/i.test(o.label)) ||
                  normOpts.find((o) => /\bchina\s*airlines\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched international airline: ${match.label}`, "choice");
    }
  }

  // 27. ON-DEMAND SERVICES (DoorDash)
  const isServicesQ = /\b(services.*utilize|on-demand|food\s*delivery|delivery\s*services?)\b/i.test(qLower);
  if (isServicesQ) {
    const match = normOpts.find((o) => /\bdoordash\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched delivery service: ${match.label}`, "choice");
    }
  }

  // 28. SPORTS WATCHED REGULARLY
  const isSportsWatchQ = /\b(sports?.*(?:watch|follow)|watch.*sports?)\b/i.test(qLower);
  if (isSportsWatchQ) {
    const match = normOpts.find((o) => /\bfootball\b/i.test(o.label)) ||
                  normOpts.find((o) => /\bauto\s*racing|nascar|f1|formula\s*1\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched sports watched: ${match.label}`, "choice");
    }
  }

  // 29. HOUSEHOLD INDUSTRIES (Computer Hardware, Engineering)
  const isHhIndustryQ = /\b(anyone\s*in\s*your\s*household.*work|household.*industr(?:y|ies))\b/i.test(qLower);
  if (isHhIndustryQ) {
    const match = normOpts.find((o) => /\bcomputer\s*hardware\b/i.test(o.label)) ||
                  normOpts.find((o) => /\bengineering\b/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched household industry: ${match.label}`, "choice");
    }
  }

  // 30. EDUCATION INDUSTRY CHECK
  const isEduIndustryCheck = /\b(profession|industry|occupation)\b/i.test(qLower) &&
    (/\beducation\b/i.test(qLower) || normOpts.some(o => /don'?t\s*work\s*in.*education/i.test(o.label)));
  if (isEduIndustryCheck) {
    const match = normOpts.find((o) => /don'?t\s*work\s*in.*education|none of the above|^none$/i.test(o.label));
    if (match) {
      return makeDecision(match.label, match.index, 0.98, `Matched education industry exclusion: ${match.label}`, "choice");
    }
  }

  return null;
}

/**
 * Decides binary / boolean questions (Yes/No, Own/Rent, etc.).
 *
 * @param {string} questionText
 * @param {Array<string|Object>} options
 * @param {Object} [persona=MEI_LIN_CHEN_PERSONA]
 * @returns {Object|null}
 */
export function decideNoul(questionText, options, persona = MEI_LIN_CHEN_PERSONA) {
  const normOpts = normalizeOptions(options);
  if (normOpts.length === 0) return null;

  const q = (questionText || "").trim();
  const qLower = q.toLowerCase();

  // 1. Hispanic / Latino origin
  if (/\b(hispanic|latino|spanish origin)\b/i.test(qLower)) {
    const noOpt = normOpts.find((o) => /^no\b|not\s*(of\s*)?hispanic/i.test(o.label));
    if (noOpt) {
      return makeDecision(noOpt.label, noOpt.index, 0.98, "Not Hispanic or Latino origin", "noul");
    }
  }

  // 2. Homeownership (Own vs Rent)
  const isOwnRentQ = /\b(own or rent|homeowner|homeownership|own.*home)\b/i.test(qLower);
  const hasOwnOpt = normOpts.some((o) => /^own\b|homeowner/i.test(o.label));
  const hasRentOpt = normOpts.some((o) => /^rent\b|renter/i.test(o.label));

  if (isOwnRentQ || (hasOwnOpt && hasRentOpt)) {
    const ownOpt = normOpts.find((o) => /^own\b|homeowner/i.test(o.label));
    if (ownOpt) {
      return makeDecision(ownOpt.label, ownOpt.index, 0.98, "Homeowner (Owns home)", "noul");
    }
  }

  // 3. Primary decision maker
  if (/\b(primary|decision maker|financial decision)\b/i.test(qLower)) {
    if (/\b(automotive|car|vehicle)\b/i.test(qLower)) {
      const equalOpt = normOpts.find((o) => /\b(equally|share|jointly)\b/i.test(o.label));
      if (equalOpt) {
        return makeDecision(equalOpt.label, equalOpt.index, 0.98, "Automotive decisions: Contribute equally", "noul");
      }
    }
    const yesOpt = normOpts.find((o) => /^yes\b|primary|sole/i.test(o.label));
    if (yesOpt) {
      return makeDecision(yesOpt.label, yesOpt.index, 0.96, "Primary financial decision maker: Yes", "noul");
    }
  }

  // 4. Children under 18
  if (/\b(child|children|under 18|dependents)\b/i.test(qLower)) {
    const yesOpt = normOpts.find((o) => /^yes\b/i.test(o.label));
    if (yesOpt) {
      return makeDecision(yesOpt.label, yesOpt.index, 0.96, "Has children under 18: Yes (son, age 3)", "noul");
    }
  }

  // 5. Firearms at home
  if (/\b(firearms?|guns?)\b/i.test(qLower)) {
    const noOpt = normOpts.find((o) => /^no\b/i.test(o.label));
    if (noOpt) {
      return makeDecision(noOpt.label, noOpt.index, 0.96, "Firearms in household: No", "noul");
    }
  }

  // 5b. Motorcycle ownership
  if (/\b(motorcycle|motorbike)\b/i.test(qLower)) {
    const noOpt = normOpts.find((o) => /^no\b/i.test(o.label));
    if (noOpt) {
      return makeDecision(noOpt.label, noOpt.index, 0.99, "Owns motorcycle: No", "noul");
    }
  }

  // 6. Medical & neurological conditions
  if (/\b(neurological|nervous\s*system|dermatology|skin\s*conditions?|diabetes|migraines?|autism|multiple\s*sclerosis)\b/i.test(qLower)) {
    if (/\b(else\s*in\s*(?:your\s*)?household|other\s*household\s*member)\b/i.test(qLower) && !/\b(high cholesterol|hypertension)\b/i.test(qLower)) {
      const noneOpt = normOpts.find((o) => /^no\b|none/i.test(o.label));
      if (noneOpt) {
        return makeDecision(noneOpt.label, noneOpt.index, 0.95, "Household other medical conditions: None", "noul");
      }
    }
    const yesOpt = normOpts.find((o) => /^yes\b/i.test(o.label));
    if (yesOpt) {
      return makeDecision(yesOpt.label, yesOpt.index, 0.96, "Medical/neurological condition: Yes (diagnosed/caregiver)", "noul");
    }
  }

  // 6b. Education industry work
  if (/\b(work|employed)\b/i.test(qLower) && /\beducation\b/i.test(qLower)) {
    const noOpt = normOpts.find((o) => /^no\b|don'?t\s*work/i.test(o.label));
    if (noOpt) {
      return makeDecision(noOpt.label, noOpt.index, 0.99, "Work in education industry: No", "noul");
    }
  }

  // 7. Voter registration
  if (/\b(registered to vote|registered voter)\b/i.test(qLower)) {
    const yesOpt = normOpts.find((o) => /^yes\b/i.test(o.label));
    if (yesOpt) {
      return makeDecision(yesOpt.label, yesOpt.index, 0.96, "Registered to vote: Yes (Republican)", "noul");
    }
  }

  // 8. US residence check
  if (/\b(live in the united states|reside in the united states|united states resident|live in the us|resident of the us)\b/i.test(qLower)) {
    const yesOpt = normOpts.find((o) => /^yes$/i.test(o.label));
    if (yesOpt) {
      return makeDecision(yesOpt.label, yesOpt.index, 0.99, "Resides in the United States: Yes (Columbus, OH)", "noul");
    }
  }

  // 9. General binary Yes/No
  const yesOpt = normOpts.find((o) => /^yes$/i.test(o.label));
  const noOpt = normOpts.find((o) => /^no$/i.test(o.label));
  if (yesOpt && noOpt && normOpts.length <= 3) {
    if (/\b(oppose data center|against data center)\b/i.test(qLower)) {
      return makeDecision(noOpt.label, noOpt.index, 0.92, "Oppose data center: No (supports oversight)", "noul");
    }
    // Default positive qualification
    return makeDecision(yesOpt.label, yesOpt.index, 0.88, "Default binary qualification: Yes", "noul");
  }

  return null;
}

/**
 * Decides Likert and rating scale questions aligning with persona sentiment.
 *
 * @param {string} questionText
 * @param {Array<string|Object>} options
 * @param {Object} [persona=MEI_LIN_CHEN_PERSONA]
 * @returns {Object|null}
 */
export function decideScore(questionText, options, persona = MEI_LIN_CHEN_PERSONA) {
  const normOpts = normalizeOptions(options);
  if (normOpts.length < 3) return null;

  const q = (questionText || "").trim();
  const qLower = q.toLowerCase();

  // Detect numeric Likert scales (e.g. 1..5, 1..7)
  const isAllNumeric = normOpts.every((o) => /^\d{1,2}$/.test(o.label));
  const hasLikertTerms = normOpts.some((o) =>
    /agree|disagree|satisfied|dissatisfied|likely|unlikely|poor|excellent|always|often|sometimes|rarely|\bnever\b(?!\s*married)|frequently|familiar|know a (lot|little)|never heard/i.test(o.label)
  );

  if (!isAllNumeric && !hasLikertTerms) return null;

  // Determine sentiment target:
  // -1: Strongly Negative / Disagree / Low rating
  // +1: Strongly Positive / Strongly Agree / High rating
  // +0.7: Favorable / Moderate Positive (e.g. 4/5 or 5-6/7 or Satisfied)
  let sentiment = 0.7; // default favorable rating for surveys
  let reason = "Default favorable survey response";

  if (/\b(spank\w*|physical punishment)\b/i.test(qLower)) {
    sentiment = -1;
    reason = "Persona is strongly against spanking";
  } else if (/\b(data\s*centers?.*oversight|environmental oversight)\b/i.test(qLower)) {
    sentiment = 1;
    reason = "Persona supports data center oversight";
  } else if (/\b(company-paid utilities|utilities paid by company)\b/i.test(qLower)) {
    sentiment = 1;
    reason = "Persona supports company-paid utilities";
  }

  // Handle all-numeric scale: 1..N
  if (isAllNumeric) {
    const N = normOpts.length;
    let targetIndex;
    if (sentiment === -1) {
      targetIndex = 0; // lowest rating (1)
    } else if (sentiment === 1) {
      targetIndex = N - 1; // highest rating
    } else {
      // favorable (e.g. 4 on 5, 5 or 6 on 7)
      targetIndex = Math.min(N - 1, Math.max(0, Math.floor(N * 0.75)));
    }
    const chosen = normOpts[targetIndex];
    return makeDecision(chosen.label, chosen.index, 0.90, `${reason} (numeric score: ${chosen.label})`, "score");
  }

  // Handle word-based Likert scale
  if (sentiment === -1) {
    const stronglyDisagree = normOpts.find((o) =>
      /strongly\s*disagree|strongly\s*oppose|very\s*dissatisfied|very\s*unlikely/i.test(o.label)
    );
    if (stronglyDisagree) {
      return makeDecision(stronglyDisagree.label, stronglyDisagree.index, 0.96, reason, "score");
    }
    const disagree = normOpts.find((o) => /disagree|dissatisfied/i.test(o.label));
    if (disagree) {
      return makeDecision(disagree.label, disagree.index, 0.92, reason, "score");
    }
  } else if (sentiment === 1) {
    const stronglyAgree = normOpts.find((o) =>
      /strongly\s*agree|strongly\s*support|completely\s*agree/i.test(o.label)
    );
    if (stronglyAgree) {
      return makeDecision(stronglyAgree.label, stronglyAgree.index, 0.96, reason, "score");
    }
    const agree = normOpts.find((o) => /^agree$|somewhat\s*agree/i.test(o.label));
    if (agree) {
      return makeDecision(agree.label, agree.index, 0.92, reason, "score");
    }
  } else {
    // Favorable sentiment: Satisfied, Agree, Likely, Often, Sometimes, Know a little/lot
    const satisfied = normOpts.find((o) =>
      /^4\s*-\s*satisfied|^satisfied$|somewhat\s*satisfied|^agree$|somewhat\s*agree|^likely$|\boften\b|\bsometimes\b|know a (little|lot)|somewhat familiar/i.test(o.label)
    );
    if (satisfied) {
      return makeDecision(satisfied.label, satisfied.index, 0.92, reason, "score");
    }
    const verySatisfied = normOpts.find((o) =>
      /very\s*satisfied|strongly\s*agree|very\s*likely|excellent/i.test(o.label)
    );
    if (verySatisfied) {
      return makeDecision(verySatisfied.label, verySatisfied.index, 0.88, reason, "score");
    }
  }

  // Fallback to proportional index
  const fallbackIndex = sentiment < 0 ? 0 : Math.min(normOpts.length - 1, Math.floor(normOpts.length * 0.75));
  const fallback = normOpts[fallbackIndex];
  return makeDecision(fallback.label, fallback.index, 0.86, `${reason} (fallback)`, "score");
}

/**
 * Evaluates harvested page controls to determine if System 1 fast-path can resolve
 * the current survey step autonomously with high confidence.
 *
 * @param {Object|Array} harvested - Harvested controls object or controls array
 * @param {Object} [persona=MEI_LIN_CHEN_PERSONA]
 * @returns {{
 *   canHandle: boolean,
 *   type?: "choice"|"score"|"noul",
 *   targetControl?: Object,
 *   confidence?: number,
 *   reason?: string
 * }}
 */
function evaluateControlsLegacy(harvested, persona = MEI_LIN_CHEN_PERSONA) {
  if (!harvested) return { canHandle: false };

  let controls = [];
  let questionText = "";

  if (Array.isArray(harvested)) {
    controls = harvested;
  } else if (typeof harvested === "object") {
    controls = harvested.controls || [];
    questionText = harvested.question || harvested.questionText || "";
  }

  if (!Array.isArray(controls) || controls.length === 0) {
    return { canHandle: false };
  }

  // If question is generic error banner (e.g. "Please correct the errors below"), check controls for true question
  if (!questionText || /please correct the errors|error occurred/i.test(questionText)) {
    const qInControl = controls.find((c) => /\?$/.test(c.label || "") || /\bwhat is\b/i.test(c.label || ""));
    if (qInControl) {
      questionText = qInControl.label;
    }
  }

  function solveArithmetic(text) {
    if (!text) return null;
    const m = text.match(/\b(?:what is|calculate|solve|how much is)\s*(\d+)\s*([\+\-\*]|plus|minus|times)\s*(\d+)/i);
    if (!m) return null;
    const n1 = parseInt(m[1], 10);
    const op = m[2].toLowerCase();
    const n2 = parseInt(m[3], 10);
    let ans;
    if (op === "+" || op === "plus") ans = n1 + n2;
    else if (op === "-" || op === "minus") ans = n1 - n2;
    else if (op === "*" || op === "times") ans = n1 * n2;
    else return null;
    return String(ans);
  }

  function solveRhyme(text, options) {
    if (!text) return null;
    const m = text.match(/\brhymes?\s+with\s*["'“]?([a-zA-Z]+)["'”]?/i);
    if (!m) return null;
    const targetWord = m[1].toLowerCase();

    const RHYME_MAP = {
      cry: new Set(["buy", "shy", "sky", "try", "fly", "why", "lie", "die", "my", "pie", "tie", "high", "sigh", "guy", "bye", "eye", "dry", "spy", "sly", "fry", "ply", "pry"]),
      cat: new Set(["bat", "hat", "mat", "rat", "fat", "sat", "pat", "chat", "flat"]),
      bake: new Set(["make", "fake", "lake", "take", "wake", "shake", "cake", "rake", "brake", "stake", "snake"]),
      cake: new Set(["make", "fake", "lake", "take", "wake", "shake", "bake", "rake", "brake", "stake", "snake"]),
      blue: new Set(["clue", "shoe", "true", "flew", "grew", "knew", "too", "two", "do", "zoo", "due", "glue", "chew", "through"]),
      day: new Set(["say", "may", "pay", "play", "stay", "way", "bay", "clay", "gray", "ray", "hay", "lay", "pray"]),
      tree: new Set(["bee", "see", "free", "three", "flee", "knee", "tea", "sea", "key", "fee", "plee"]),
      light: new Set(["bright", "night", "sight", "fight", "flight", "right", "tight", "white", "bite", "kite", "mite", "quite"]),
      bear: new Set(["care", "dare", "fair", "hair", "share", "stare", "pear", "wear", "tear", "chair", "rare", "there", "where"]),
      ring: new Set(["sing", "wing", "king", "thing", "bring", "spring", "fling", "sting"]),
      sun: new Set(["run", "fun", "gun", "done", "one", "won", "bun", "pun", "none", "son"]),
      boat: new Set(["coat", "float", "goat", "throat", "note", "wrote", "vote", "quote"]),
      cold: new Set(["bold", "gold", "hold", "sold", "told", "old", "fold"]),
      red: new Set(["bed", "fed", "led", "said", "head", "bread", "read", "shed", "dead"]),
      car: new Set(["far", "bar", "star", "jar", "tar", "scar"]),
      hot: new Set(["pot", "not", "got", "lot", "shot", "spot", "knot", "dot", "plot"])
    };

    const targetSet = RHYME_MAP[targetWord];
    const matching = [];
    for (const opt of options) {
      if (opt.isSubmitOrNext) continue;
      const optWord = (opt.label || opt.text || opt.value || "").trim().toLowerCase();
      if (!optWord) continue;
      if (targetSet && targetSet.has(optWord)) {
        matching.push(opt);
      } else if (targetWord.length >= 3 && optWord.length >= 3 && targetWord.slice(-3) === optWord.slice(-3) && targetWord !== optWord) {
        matching.push(opt);
      }
    }
    return matching.length > 0 ? matching : null;
  }

  function solveExplicitInstruction(text, options) {
    if (!text) return null;
    const cleanText = text.trim();
    // 1. Quoted instruction: select "Strongly Agree"
    const m = cleanText.match(/(?:select|choose|pick|click|mark)\s+["'“]([^"'”]+)["'”]/i);
    if (m) {
      const targetLabel = m[1].trim().toLowerCase();
      const match = options.find(o => !o.isSubmitOrNext && (o.label || "").trim().toLowerCase() === targetLabel);
      if (match) return [match];
    }
    // 2. Unquoted instruction with attention prompt
    const isAttentionPrompt = /\b(?:attention|reading carefully|quality (?:control|check|assurance)|verify (?:that )?you|show (?:that )?you|robot|automated|trap question)\b/i.test(cleanText) ||
      /\b(?:please|must)\s+(?:select|choose|pick|mark)\b/i.test(cleanText);
    if (isAttentionPrompt) {
      for (const opt of options) {
        if (opt.isSubmitOrNext) continue;
        const optLabel = (opt.label || opt.text || "").trim();
        if (!optLabel || optLabel.length < 2) continue;
        const escaped = optLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pat = new RegExp(`(?:select|choose|pick|mark)\\s+(?:the\\s+option\\s+)?["'“]?${escaped}["'”]?\\b`, "i");
        if (pat.test(cleanText)) {
          return [opt];
        }
      }
      const posMatch = cleanText.match(/\b(?:select|choose|pick|mark)\s+(?:the\s+)?(first|second|third|fourth|fifth|last)\s+option\b/i);
      if (posMatch) {
        const actionable = options.filter(o => !o.isSubmitOrNext);
        const posMap = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4 };
        const word = posMatch[1].toLowerCase();
        const idx = word === "last" ? actionable.length - 1 : posMap[word];
        if (idx !== undefined && actionable[idx]) {
          return [actionable[idx]];
        }
      }
    }
    return null;
  }

  const mathAns = solveArithmetic(questionText);
  if (mathAns !== null) {
    const matchingChoice = controls.find((c) => !c.isSubmitOrNext && ((c.label || "").trim() === mathAns || (c.value || "").trim() === mathAns));
    if (matchingChoice) {
      return {
        canHandle: true,
        type: "choice",
        targetControl: matchingChoice,
        confidence: 0.99,
        reason: `Resolved arithmetic check (${questionText}) -> ${mathAns}`,
      };
    }
    const textControl = controls.find((c) => (c.role === "textbox" || c.tag === "input") && !c.isSubmitOrNext);
    if (textControl) {
      return {
        canHandle: true,
        type: "text",
        textValue: mathAns,
        targetControl: textControl,
        confidence: 0.99,
        reason: `Resolved arithmetic check (${questionText}) -> ${mathAns}`,
      };
    }
  }

  const rhymeMatches = solveRhyme(questionText, controls);
  if (rhymeMatches && rhymeMatches.length > 0) {
    return {
      canHandle: true,
      type: rhymeMatches.length > 1 ? "multi_choice" : "choice",
      targetControls: rhymeMatches,
      targetControl: rhymeMatches[0],
      confidence: 0.99,
      reason: `Resolved rhyming attention check: ${rhymeMatches.map(m => m.label).join(", ")}`,
    };
  }

  const explicitMatches = solveExplicitInstruction(questionText, controls);
  if (explicitMatches && explicitMatches.length > 0) {
    return {
      canHandle: true,
      type: explicitMatches.length > 1 ? "multi_choice" : "choice",
      targetControls: explicitMatches,
      targetControl: explicitMatches[0],
      confidence: 0.99,
      reason: `Resolved explicit instruction attention check: ${explicitMatches.map(m => m.label).join(", ")}`,
    };
  }

  // Check for open-ended text areas requiring System 2
  const hasTextArea = controls.some((c) => {
    const isTextArea = c.tag === "textarea" || (c.role === "textbox" && c.tag === "textarea");
    return isTextArea && !c.isSubmitOrNext;
  });

  if (hasTextArea) {
    return { canHandle: false, reason: "needs_system2" };
  }

  // Handle confirmation/consent checkboxes (e.g. "I confirm", "I agree", "I accept")
  const confirmCheckbox = controls.find((c) =>
    (c.role === "checkbox" || c.type === "checkbox") &&
    !c.isSubmitOrNext &&
    /\b(confirm|agree|accept|consent|acknowledge|certif|understand|read and)\b/i.test(c.label || "")
  );
  if (confirmCheckbox) {
    return {
      canHandle: true,
      type: "confirm_checkbox",
      targetControl: confirmCheckbox,
      confidence: 0.99,
      reason: "Consent/confirmation checkbox auto-checked",
    };
  }

  // Filter for actionable option controls (radios, checkboxes, select options)
  let actionable = controls.filter(
    (c) =>
      !c.isSubmitOrNext &&
      (c.role === "radio" || c.type === "radio" || c.role === "checkbox" || c.type === "checkbox" || c.role === "option")
  );

  if (actionable.length === 0) {
    const buttonOptions = controls.filter((c) => !c.isSubmitOrNext && (c.role === "button" || c.tag === "button"));
    if (buttonOptions.length > 1) {
      actionable = buttonOptions;
    }
  }

  if (actionable.length === 0) {
    const textControl = controls.find((c) => (c.role === "textbox" || c.tag === "input") && !c.isSubmitOrNext);
    if (textControl) {
      const qLower = `${questionText || ""} ${textControl.label || ""}`.toLowerCase();
      let textValue = null;
      let reason = null;
      // DOB fieldset: match by the control's OWN label (Month/Day/Year), gated on a
      // birth question. This is deterministic — no coordinate/vision needed.
      const dobQ = /\b(born|birth|date of birth)\b/i.test(qLower);
      if (dobQ && /month/i.test(textControl.label || "")) {
        textValue = String(persona.date_of_birth?.month || 4).padStart(2, "0");
        reason = "Matched birth month demographic";
      } else if (dobQ && /year/i.test(textControl.label || "")) {
        textValue = String(persona.date_of_birth?.year || 1994);
        reason = "Matched birth year demographic";
      } else if (dobQ && /day/i.test(textControl.label || "")) {
        textValue = String(persona.date_of_birth?.day || 10).padStart(2, "0");
        reason = "Matched birth day demographic";
      } else if (/\b(earn.*(?:year|approx)|household.*earn|annual.*income|household.*income|income.*household)\b/i.test(qLower)) {
        textValue = "135000";
        reason = "Matched household income demographic: 135000";
      } else if (/\b(personal.*income|your.*income|individual.*income)\b/i.test(qLower)) {
        textValue = "85000";
        reason = "Matched personal income demographic: 85000";
      } else if (/\b(zip|postal\s*code)\b/i.test(qLower)) {
        textValue = persona.location?.zip || "43065";
        reason = "Matched ZIP code demographic";
      } else if (/\b(birth\s*year|year\s*(?:of\s*)?birth|year.*born|born\s*in)\b/i.test(qLower)) {
        textValue = String(persona.date_of_birth?.year || 1994);
        reason = "Matched birth year demographic";
      } else if (/\b(member\s*2|spouse|husband)\b/i.test(qLower) && /\b(age|how old)\b/i.test(qLower)) {
        textValue = "34";
        reason = "Matched household member 2 (spouse) age: 34";
      } else if (/\b(member\s*3|child|son)\b/i.test(qLower) && /\b(age|how old)\b/i.test(qLower)) {
        textValue = "3";
        reason = "Matched household member 3 (son) age: 3";
      } else if (/\b(age|how old)\b/i.test(qLower)) {
        textValue = String(persona.age || 32);
        reason = "Matched age demographic";
      } else if (/\b(birth\s*day|day.*born|day\s*of\s*(?:the\s*)?month)\b/i.test(qLower)) {
        textValue = String(persona.date_of_birth?.day || 10);
        reason = "Matched birth day demographic";
      } else if (/\b(how many people.*household|household.*(?:size|how many|number)|people live in your household|total.*household)\b/i.test(qLower)) {
        textValue = "3";
        reason = "Matched household size: 3 (self, spouse, 1 child)";
      } else if (/\b(how many children|children.*(?:in|under)|number of children)\b/i.test(qLower)) {
        textValue = "1";
        reason = "Matched children count: 1 (son, age 3)";
      } else if (/\b(how many adults|adults.*household|number of adults)\b/i.test(qLower)) {
        textValue = "2";
        reason = "Matched adults count: 2 (self and spouse)";
      } else if (/(?:how many\s*(?:leisure\s*)?vacations|number of\s*(?:leisure\s*)?vacations|vacations.*(?:take|per year))/i.test(qLower)) {
        textValue = "3";
        reason = "Matched vacation frequency: 3 vacations/year";
      } else if (/(?:total\s*days.*(?:vacation|trip|travel)|how many\s*(?:total\s*)?days|days.*(?:vacation|trip|travel))/i.test(qLower)) {
        textValue = "14";
        reason = "Matched vacation total days: 14 days/year";
      }
      if (textValue) {
        return {
          canHandle: true,
          type: "text",
          textValue,
          targetControl: textControl,
          confidence: 0.98,
          reason,
        };
      }
      const isNum = textControl.type === "number" || /\b(number|how many|count|quantity|numeric)\b/i.test(qLower);
      const fallbackVal = isNum ? "1" : (/\b(why|explain|tell us|comments?|thoughts?|feedback|opinion)\b/i.test(qLower) ? "Good quality and provides great value for my family." : "None");
      return {
        canHandle: true,
        type: "text",
        textValue: fallbackVal,
        targetControl: textControl,
        confidence: 0.75,
        reason: isNum ? "numeric_input_safe_fallback" : "text_input_safe_fallback",
      };
    }
    return { canHandle: false };
  }

  // If questionText is not provided, check if controls share an aria-describedby or fieldset legend
  const inferredQuestion = questionText || "";

  // Evaluate Choice, Score, and Noul candidates and select highest confidence (preferring Choice for demographic specifics)
  const choiceDecision = decideChoice(inferredQuestion, actionable, persona);
  const scoreDecision = decideScore(inferredQuestion, actionable, persona);
  const noulDecision = decideNoul(inferredQuestion, actionable, persona);

  const candidates = [
    choiceDecision && choiceDecision.confidence >= 0.85 ? { type: "choice", decision: choiceDecision } : null,
    scoreDecision && scoreDecision.confidence >= 0.85 ? { type: "score", decision: scoreDecision } : null,
    noulDecision && noulDecision.confidence >= 0.85 ? { type: "noul", decision: noulDecision } : null,
  ].filter(Boolean);

  if (candidates.length > 0) {
    // Sort descending by confidence; if equal, prefer choice > score > noul
    candidates.sort((a, b) => (b.decision.confidence - a.decision.confidence));
    const best = candidates[0];
    return {
      canHandle: true,
      type: best.type,
      targetControl: actionable[best.decision.index],
      confidence: best.decision.confidence,
      reason: best.decision.reason,
    };
  }

  return { canHandle: false, reason: "needs_system2" };
}



/** Typed groups are resolved without leaking execution coordinates into decisions. */
export function evaluateControls(harvested, persona = MEI_LIN_CHEN_PERSONA) {
  const group = singleTypedGroup(harvested);
  if (group) return evaluateTypedGroup(group, persona);
  if (harvested?.questionGroups?.some(g => g.semanticType)) return { canHandle: false, reason: 'multiple_question_groups' };
  return evaluateControlsLegacy(harvested, persona);
}

function answerFromLegacy(group, legacy) {
  if (!legacy?.canHandle) return legacy || { canHandle: false, reason: 'needs_system2' };
  const chosen = legacy.targetControls?.length ? legacy.targetControls : [legacy.targetControl].filter(Boolean);
  let answer;
  if (group.semanticType === 'multi_choice' || group.multiple) {
    answer = { type: 'set', optionIds: chosen.map(c => c.optionId) };
  } else if (group.semanticType === 'rating') {
    answer = { type: 'number', value: chosen[0]?.numericValue };
  } else if (group.semanticType === 'numeric') {
    answer = { type: 'number', value: Number(legacy.textValue) };
  } else if (['text', 'date'].includes(group.semanticType)) {
    answer = { type: 'text', value: legacy.textValue };
  } else answer = { type: 'single', optionId: chosen[0]?.optionId };
  return typedDecision(group, answer, legacy.confidence, legacy.reason);
}

function evaluateTypedGroup(group, persona) {
  if (group.semanticType === 'matrix') {
    const rows = {};
    let confidence = 1;
    for (const row of group.rows || []) {
      const result = evaluateTypedGroup({ ...row, title: `${group.title || ''} ${row.title || ''}` }, persona);
      if (!result.canHandle) return result;
      rows[row.rowId] = result.answer;
      confidence = Math.min(confidence, result.confidence);
    }
    if (!Object.keys(rows).length) return { canHandle: false, reason: 'empty_matrix' };
    return typedDecision(group, { type: 'rowMapping', rows }, confidence, 'typed_matrix_rows');
  }
  if (group.semanticType === 'slider') {
    const c = group.validationConstraints || {};
    const min = c.min ?? 0;
    const max = c.max ?? 100;
    const step = c.step === 'any' ? null : (c.step ?? 1);
    let value = min + (max - min) * (/spank|physical punishment/i.test(group.title || '') ? 0 : 0.75);
    if (step > 0) value = min + Math.round((value - min) / step) * step;
    value = Math.min(max, Math.max(min, value));
    return typedDecision(group, { type: 'number', value }, 0.9, 'bounded_slider_score');
  }
  if (!['single_choice', 'multi_choice', 'dropdown', 'rating', 'numeric', 'text', 'date'].includes(group.semanticType)) {
    return { canHandle: false, reason: `unsupported_semantic_type:${group.semanticType}` };
  }
  const options = (group.options || []).filter(o => !o.disabled);
  const question = group.title || '';
  if (!options.length) return { canHandle: false, reason: 'no_enabled_options' };
  if (group.semanticType === 'date' && /birth|born/i.test(question)) {
    const dob = persona.date_of_birth;
    return typedDecision(group, { type: 'text', value: `${dob.year}-${String(dob.month).padStart(2, '0')}-${String(dob.day).padStart(2, '0')}` }, 0.98, 'birth_date');
  }
  let legacy = evaluateControlsLegacy({ controls: options, question }, persona);
  // Two-column matrix opinion scales do not have a neutral column.
  if (!legacy.canHandle && ['single_choice', 'rating'].includes(group.semanticType) && options.length === 2) {
    const positive = options.find(o => /^agree$|^satisfied$|^likely$/i.test(o.label || ''));
    if (positive) legacy = { canHandle: true, targetControl: positive, confidence: 0.9, reason: 'binary_opinion_scale' };
  }
  // Native dropdowns already expose enabled options with stable IDs and stored values.
  // Preserve persona/attention-check matches; otherwise use the first enabled option.
  if (!legacy.canHandle && (group.semanticType === 'dropdown' || group.widgetType === 'select')) {
    legacy = { canHandle: true, targetControl: options[0], confidence: 0.75, reason: 'dropdown_first_option_fallback' };
  }
  // Single-choice questions need the same last-resort answer as checkboxes.
  // Enabled options are already filtered above; never default to an exclusive choice.
  if (!legacy.canHandle && group.semanticType === 'single_choice') {
    const first = options.find(o => !o.exclusive);
    if (first) legacy = { canHandle: true, targetControl: first, confidence: 0.75, reason: 'single_choice_first_option_fallback' };
  }
  // Multi-choice fallback: when no demographic/heuristic match fires, pick the
  // first non-exclusive option so the question is answered rather than skipped.
  if (!legacy.canHandle && (group.semanticType === 'multi_choice' || group.multiple)) {
    const first = options.find(o => !o.exclusive);
    if (first) legacy = { canHandle: true, targetControl: first, confidence: 0.75, reason: 'multi_choice_first_option_fallback' };
  }
  if (!legacy.canHandle && group.semanticType === 'numeric') {
    const c = group.validationConstraints || {};
    const val = c.min !== undefined && c.min > 0 ? String(c.min) : "1";
    return typedDecision(group, { type: 'text', value: val }, 0.75, 'numeric_fallback_value');
  }
  if (!legacy.canHandle && group.semanticType === 'text') {
    const hasTextArea = group.widgetType === 'textarea' || options.some(o => o.tag === 'textarea');
    if (hasTextArea) return { canHandle: false, reason: 'needs_system2' };
    const defaultText = /why|explain|reason|opinion|comment|feedback/i.test(question)
      ? "Good quality and provides great value for my family."
      : "None";
    return typedDecision(group, { type: 'text', value: defaultText }, 0.75, 'text_fallback_value');
  }
  if (legacy.canHandle && (group.semanticType === 'multi_choice' || group.multiple)) {
    let chosen = legacy.targetControls?.length ? [...legacy.targetControls] : [legacy.targetControl];
    const min = group.validationConstraints?.minSelections ?? (group.validationConstraints?.required ? 1 : 0);
    // Obtain additional independently matched options, never pad an answer with arbitrary IDs.
    while (chosen.length < min && !chosen.some(o => o.exclusive)) {
      const remaining = options.filter(o => !chosen.includes(o) && !o.exclusive);
      const next = evaluateControlsLegacy({ controls: remaining, question }, persona);
      if (!next.canHandle || !next.targetControl || chosen.includes(next.targetControl)) break;
      chosen.push(next.targetControl);
    }
    legacy = { ...legacy, targetControls: chosen };
  }
  return answerFromLegacy(group, legacy);
}

// ---------- Neural Laya (Unsloth Studio /v1/systemone) Integration ----------

/**
 * Formats persona into a compact state string for Laya encoder context.
 *
 * @param {Object} [persona=MEI_LIN_CHEN_PERSONA]
 * @returns {string}
 */
export function formatPersonaState(persona = MEI_LIN_CHEN_PERSONA) {
  const p = persona || MEI_LIN_CHEN_PERSONA;
  const childStr = Array.isArray(p.children) ? p.children.join("; ") : (p.children || "none");
  return `Respondent profile: Name: ${p.name || p.alias_name}. Age: ${p.age}. Gender: ${p.gender}. Race: ${p.race}. Location: ${p.location?.city || "Columbus"}, ${p.location?.state || "Ohio"} ${p.location?.zip || "43065"}. Marital Status: ${p.marital_status}. Children: ${childStr}. Education: ${p.education}. Occupation: ${p.occupation?.status}, ${p.occupation?.field}, ${p.occupation?.role}. Household Income: ${p.household_income}. Politics: ${p.politics?.registration}, ${p.politics?.leaning}. Homeownership: ${p.homeownership}. Views: Spanking (${p.views?.spanking || "against"}), Data centers (${p.views?.data_center_oversight || "supports"}), Firearms (${p.views?.firearms_at_home || "none"}).`;
}

/**
 * Queries Unsloth Studio /v1/systemone endpoint running Laya.
 *
 * @param {string} state - Context/state description
 * @param {Object} questions - Mapping of question_id -> QuestionIn
 * @param {Object} [options={}] - Config overrides (endpoint, apiKey, model, timeoutMs)
 * @returns {Promise<Object>}
 */
export function normalizeUnslothModel(model) {
  if (!model) return "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF";
  const m = String(model).trim();
  if (/swift.*qwen/i.test(m) || m.toLowerCase() === "swift") {
    return "ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF";
  }
  if (/huihui/i.test(m)) {
    return "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF";
  }
  return m;
}

export async function queryUnslothSystemOne(state, questions, options = {}) {
  const baseUrl = options.baseUrl || process.env.UNSLOTH_STUDIO_BASE_URL || "http://tank.tail576f3e.ts.net:8888";
  const apiKey = options.apiKey || process.env.UNSLOTH_STUDIO_API_KEY || "sk-unsloth-3806b3388ca2c8f925f8a2a7aeb78445";
  const systemOneModel = options.systemOneModel || process.env.UNSLOTH_SYSTEMONE_MODEL || "laya-english";
  const chatModel = normalizeUnslothModel(options.chatModel || options.model || process.env.UNSLOTH_CHAT_MODEL || "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF");
  const timeoutMs = options.timeoutMs ?? 60000;

  const questionKey = Object.keys(questions)[0] || "q";
  const q = questions[questionKey] || {};
  const instructions = String(q.instructions || "").toLowerCase();
  const isAttentionCheck = /\b(paying attention|attention check|select the (number|color|word|animal)|not a (color|animal|number)|trap question)\b/i.test(instructions);

  // Try /v1/systemone (Laya ~100ms ultra-fast classifier) first if NOT an attention check
  if (!isAttentionCheck && !options.skipSystemOne) {
    const systemOneUrl = options.endpoint || `${baseUrl}/v1/systemone`;
    try {
      const res = await fetch(systemOneUrl, {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: systemOneModel, state, questions }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)),
      });
      if (res.ok) {
        const data = await res.json();
        const ans = data?.answers?.[questionKey];
        const prob = ans?.probabilities?.[ans?.choice] ?? ans?.confidence ?? 0;
        const numCriteria = Object.keys(q.criteria || {}).length || 4;
        const threshold = Math.max(0.20, 0.85 / numCriteria);
        if (ans?.choice && prob >= threshold) {
          return data;
        }
      }
    } catch (err) {
      // Fall through to chat completions fallback
    }
  }

  // Fallback / Attention Check: use /v1/chat/completions with ukisai/Swift-Qwen3.8-27b
  const optionLabels = Object.keys(q.criteria || {});
  const numberedOptions = optionLabels.map((lbl, i) => `${i + 1}. ${lbl}`).join("\n");

  const systemPrompt = `You are a survey respondent participating in online research to earn rewards.
Answer questions realistically matching the respondent profile below.
CRITICAL RULES:
1. Identify and avoid attention traps / fake items (e.g. impossible claims like performing for 500k people, non-existent towns, fake shows).
2. For normal activity / product / media lists, pick realistic, common items that fit an active adult.
3. For conflict-of-interest screener questions (e.g. asking if you or family work in marketing, market research, advertising, media, PR), ALWAYS choose "None of the above" or "No". For normal product/interest lists, choose realistic positive options.
4. Reply with ONLY the option number (e.g. "2"), nothing else. No explanation.

Profile: ${state}`;
  const userPrompt = `Question: ${q.instructions || "Select the best option."}\n\nOptions:\n${numberedOptions}\n\nReply with ONLY the number of the best option.`;

  const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: chatModel,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 1024,
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!chatRes.ok) {
    const errorText = await chatRes.text().catch(() => "");
    throw new Error(`Chat completions HTTP ${chatRes.status}: ${errorText}`);
  }

  const chatData = await chatRes.json();
  const msg = chatData.choices?.[0]?.message || {};
  let rawContent = (msg.content || "").trim();
  let chosenIdx = -1;

  if (rawContent) {
    const numMatch = rawContent.match(/\b(\d+)\b/);
    if (numMatch) {
      chosenIdx = parseInt(numMatch[1], 10) - 1;
    } else {
      const lower = rawContent.toLowerCase();
      chosenIdx = optionLabels.findIndex(l => lower.includes(l.toLowerCase()) || l.toLowerCase().includes(lower));
    }
  }

  if (chosenIdx < 0 && msg.reasoning_content) {
    const rc = msg.reasoning_content;
    const matchEnd = rc.match(/(?:output|choose|select|pick|answer|option)\s*[:=]?\s*(\d+)/i) || rc.match(/\b(\d+)\b[^\d]*$/);
    if (matchEnd) {
      chosenIdx = parseInt(matchEnd[1], 10) - 1;
    }
  }

  if (chosenIdx < 0 || chosenIdx >= optionLabels.length) {
    throw new Error(`Chat response did not map to valid option: "${rawContent || msg.reasoning_content?.slice(0, 100)}"`);
  }

  return {
    model: chatData.model || chatModel,
    answers: {
      [questionKey]: {
        type: "choice",
        choice: optionLabels[chosenIdx],
        confidence: 0.85,
        probabilities: {
          [optionLabels[chosenIdx]]: 0.85,
        },
      },
    },
  };
}

/**
 * Evaluates candidate controls using the live Laya neural model served by Unsloth Studio.
 */
async function evaluateControlsNeuralLegacy(harvested, persona = MEI_LIN_CHEN_PERSONA, options = {}) {
  const controls = Array.isArray(harvested) ? harvested : harvested?.controls || [];
  const questionText = typeof harvested?.question === "string" ? harvested.question : (options.questionText || "");

  if (!controls || controls.length === 0) return { canHandle: false };

  // Filter for actionable option controls
  let actionable = controls.filter(
    (c) =>
      !c.isSubmitOrNext &&
      (c.role === "radio" || c.type === "radio" || c.role === "option" || c.role === "checkbox" || c.type === "checkbox")
  );

  if (actionable.length === 0) {
    const buttonOptions = controls.filter((c) => !c.isSubmitOrNext && (c.role === "button" || c.tag === "button"));
    if (buttonOptions.length > 1) {
      actionable = buttonOptions;
    }
  }

  if (actionable.length === 0) return { canHandle: false };

  // Freeform unhandled textareas (open-ended essay questions) still require System 2
  const hasTextArea = controls.some((c) => {
    const isTextArea = c.tag === "textarea" || (c.role === "textbox" && c.tag === "textarea");
    return isTextArea && !c.isSubmitOrNext;
  });
  if (hasTextArea) return { canHandle: false, reason: "needs_system2" };

  try {
    const state = formatPersonaState(persona);
    const criteriaObj = {};
    for (const c of actionable) {
      const lbl = (c.label || c.value || "Option").trim();
      criteriaObj[lbl] = lbl;
    }

    const payloadQuestions = {
      survey_question: {
        type: "choice",
        instructions: questionText || "Select the best option matching the respondent profile.",
        criteria: criteriaObj,
      },
    };

    const fetchFn = options.fetchFn || queryUnslothSystemOne;
    const result = await fetchFn(state, payloadQuestions, options);
    const answer = result?.answers?.survey_question;
    if (!answer || answer.type !== "choice" || !answer.choice) {
      return { canHandle: false, reason: "laya_no_choice" };
    }

    // Match chosen label back to actionable control
    const chosenIndex = actionable.findIndex(
      (c) => (c.label || c.value || "").trim() === answer.choice.trim()
    );

    if (chosenIndex === -1) {
      return { canHandle: false, reason: "laya_unmatched_choice" };
    }

    const choiceProb = answer.probabilities?.[answer.choice] ?? answer.confidence ?? 0.85;
    const minProb = options.minProbability ?? Math.max(0.20, 0.85 / actionable.length);
    if (choiceProb < minProb) {
      return { canHandle: false, reason: "laya_low_confidence", probability: choiceProb };
    }

    return {
      canHandle: true,
      type: "choice",
      targetControl: actionable[chosenIndex],
      confidence: choiceProb,
      reason: `unsloth_laya_neural (model: ${result.model || "laya"})`,
      raw: answer,
    };
  } catch (err) {
    return { canHandle: false, reason: `laya_error: ${err.message || String(err)}` };
  }
}

/** Neural categorical fallbacks obey the same ID/value contract as heuristics. */
export async function evaluateControlsNeural(harvested, persona = MEI_LIN_CHEN_PERSONA, options = {}) {
  const group = singleTypedGroup(harvested);
  if (!group) {
    if (harvested?.questionGroups?.some(g => g.semanticType)) return { canHandle: false, reason: 'multiple_question_groups' };
    return evaluateControlsNeuralLegacy(harvested, persona, options);
  }
  if (!['single_choice', 'multi_choice', 'dropdown', 'rating'].includes(group.semanticType)) return evaluateTypedGroup(group, persona);
  const result = await evaluateControlsNeuralLegacy({ question: group.title, controls: group.options.filter(o => !o.disabled) }, persona, options);
  return answerFromLegacy(group, result);
}
