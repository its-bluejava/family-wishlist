export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// Days until the next birthday, counted in the viewer's own time zone.
// A February 29 birthday is celebrated on the 28th in other years.
export function nextBirthday(person, now = new Date()) {
  if (!person.birthMonth) return null;
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  for (const year of [now.getFullYear(), now.getFullYear() + 1]) {
    const lastDay = new Date(Date.UTC(year, person.birthMonth, 0)).getUTCDate();
    const date = Date.UTC(year, person.birthMonth - 1, Math.min(person.birthDay, lastDay));
    if (date >= today) {
      return {
        days: Math.round((date - today) / 86400_000),
        turning: person.birthYear ? year - person.birthYear : null,
      };
    }
  }
}

export const birthdayDate = (person) => `${MONTHS[person.birthMonth - 1]} ${person.birthDay}`;

export function birthdayCountdown(person, now) {
  const next = nextBirthday(person, now);
  return next ? countdown(next.days) : "";
}

export function countdown(days) {
  if (days === 0) return "Today!";
  if (days === 1) return "Tomorrow";
  if (days < 60) return `In ${days} days`;
  return `In ${Math.round(days / 30.44)} months`;
}

// Christmas gifts count from October 1 to the next, so the list starts fresh each year.
export function christmasSeasonStart(now = new Date()) {
  return new Date(now.getFullYear() - (now.getMonth() < 9 ? 1 : 0), 9, 1).getTime();
}

// The day of the month of the nth given weekday (0 is Sunday).
const nthWeekday = (year, month, weekday, n) => 1 + ((weekday - new Date(year, month, 1).getDay() + 7) % 7) + (n - 1) * 7;

// Holidays for people with a certain label, on their US dates.
const HOLIDAYS = [
  { name: "Valentine's Day", label: "partner", on: (y) => new Date(y, 1, 14) },
  { name: "Mother's Day", label: "mom", on: (y) => new Date(y, 4, nthWeekday(y, 4, 0, 2)) },
  { name: "Father's Day", label: "dad", on: (y) => new Date(y, 5, nthWeekday(y, 5, 0, 3)) },
  // The first Sunday after Labor Day, which is the first Monday of September.
  { name: "Grandparents Day", label: "grandparent", on: (y) => new Date(y, 8, nthWeekday(y, 8, 1, 1) + 6) },
];

// The next year of birthdays and holidays, soonest first. `occasion` is the
// gift label that goes with each event.
export function comingUp(people, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const event = (date, details) => ({ ...details, date, days: Math.round((date - today) / 86400_000) });
  const holiday = (on, details) => {
    const thisYear = on(today.getFullYear());
    return event(thisYear >= today ? thisYear : on(today.getFullYear() + 1), details);
  };

  // `count` is the age or number of years it will be, if the year is known.
  const yearly = (month, day, year, details) => {
    const { days, turning } = nextBirthday({ birthMonth: month, birthDay: day, birthYear: year }, now);
    return event(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days), { ...details, count: turning });
  };

  const events = [
    ...people.filter((p) => p.birthMonth).map((p) =>
      yearly(p.birthMonth, p.birthDay, p.birthYear, { name: `${p.name}'s birthday`, occasion: "Birthday", people: [p] })),
    ...people.filter((p) => p.anniversary).map((p) =>
      yearly(p.anniversary.month, p.anniversary.day, p.anniversary.year, { name: `Anniversary with ${p.name}`, occasion: "Anniversary", people: [p] })),
    ...HOLIDAYS.map((h) => holiday(h.on, { name: h.name, occasion: h.name, people: people.filter((p) => p.labels.includes(h.label)) })),
  ].filter((e) => e.people.length);
  if (people.length) events.push(holiday((y) => new Date(y, 11, 25), { name: "Christmas", occasion: "Christmas", people }));
  return events.sort((a, b) => a.date - b.date);
}
