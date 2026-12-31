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
  if (!next) return "";
  if (next.days === 0) return "Today!";
  if (next.days === 1) return "Tomorrow";
  if (next.days < 60) return `In ${next.days} days`;
  return `In ${Math.round(next.days / 30.44)} months`;
}

// Christmas gifts count from October 1 to the next, so the list starts fresh each year.
export function christmasSeasonStart(now = new Date()) {
  return new Date(now.getFullYear() - (now.getMonth() < 9 ? 1 : 0), 9, 1).getTime();
}
