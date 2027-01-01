import { api } from "./api.js";
import { MONTHS, nextBirthday, birthdayDate, birthdayCountdown, christmasSeasonStart, comingUp, countdown } from "./dates.js";
import { GUIDE } from "./guide.js";

const PAPERS = ["stripes", "dots", "checks", "zigzag", "confetti", "waves", "sharks"];
const main = document.getElementById("main");
const header = document.getElementById("top");
let me = null;
let needsSetup = false;

// ---------------------------------------------------------------- page building

// Builds an element. Text is always added as text, never as HTML, so nothing
// a family member types can run as code.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value") el.value = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return el;
}

// Amounts travel in cents.
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;
const moneyInput = (name, cents, props) =>
  h("input", { name, inputmode: "decimal", autocomplete: "off", maxlength: 12, value: cents ? (cents / 100).toFixed(cents % 100 ? 2 : 0) : "", ...props });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

let toastTimer;
function toast(message, action) {
  const box = document.getElementById("toast");
  box.replaceChildren(h("span", {}, message));
  if (action) {
    box.append(h("button", { type: "button", onclick: () => { box.classList.remove("show"); action.run(); } }, action.label));
  }
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("show"), action ? 8000 : 4000);
}

function field(label, input, hint) {
  const id = `f-${input.name}`;
  input.id = id;
  if (hint) input.setAttribute("aria-describedby", `${id}-hint`);
  return h("div", { class: "field" }, h("label", { for: id }, label), input, hint && h("p", { class: "hint", id: `${id}-hint` }, hint));
}

// A form that shows errors in place and blocks double submits.
function form({ submit, onsubmit, cancel }, ...children) {
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const button = h("button", { class: "primary" }, submit);
  return h(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        if (button.disabled) return;
        error.hidden = true;
        button.disabled = true;
        try {
          await onsubmit(Object.fromEntries(new FormData(event.target)), event.target);
        } catch (e) {
          error.textContent = e.message;
          error.hidden = false;
        } finally {
          button.disabled = false;
        }
      },
    },
    ...children.filter(Boolean),
    error,
    h("div", { class: "actions" }, button, cancel && h("button", { type: "button", onclick: cancel }, "Cancel")),
  );
}

function openDialog(title, build) {
  const dialog = h("dialog", { "aria-labelledby": "dialog-title", onclose: () => { dialog.remove(); catchUp(); } });
  dialog.append(h("h2", { id: "dialog-title" }, title), ...[build(() => dialog.close())].flat());
  document.body.append(dialog);
  dialog.showModal();
}

function confirmDialog({ title, body, confirm, cancel = "Cancel", danger, run }) {
  openDialog(title, (close) => {
    const button = h("button", { class: danger ? "danger" : "primary", type: "button" }, confirm);
    button.addEventListener("click", async () => {
      button.disabled = true;
      close();
      await attempt(run);
    });
    return [h("p", {}, body), h("div", { class: "actions" }, button, h("button", { type: "button", onclick: close }, cancel))];
  });
}

async function attempt(run) {
  try {
    await run();
  } catch (error) {
    if (error.status === 401) return start();
    toast(error.message);
    await render({ keepPlace: true });
  }
}

const paperBand = (paper, ...children) => h("div", { class: `paper paper-${paper}` }, ...children);
const tag = (level, name, sub) => h("div", { class: "tag" }, h(level, {}, name), sub && h("p", {}, sub));

function itemText(item, ...notes) {
  return h(
    "div",
    { class: "item-main" },
    item.photo && h("img", { class: "photo", src: item.photo, alt: "", loading: "lazy" }),
    h("div", { class: "item-text" },
      h("h3", {}, item.name),
      (item.count ?? item.wanted) > 1 && h("p", { class: "quantity" }, `Quantity: ${item.count ?? item.wanted}`),
      item.price && h("p", { class: "quantity" }, money(item.price), (item.count ?? item.wanted) > 1 && " each"),
      item.description && h("p", { class: "description" }, item.description),
      item.link &&
        h("a", { class: "outside", href: item.link, target: "_blank", rel: "noopener noreferrer" },
          `View on ${new URL(item.link).hostname.replace(/^www\./, "")}`),
      ...notes),
  );
}

// Shrinks a photo before it's sent, which keeps pages quick and drops details
// phones store in photos, like where they were taken.
async function shrinkPhoto(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error("That photo couldn't be read. Try a different one.");
  }
  const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
  const canvas = h("canvas", { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff"; // Behind see-through pictures.
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.82);
}

function dataToBlob(address) {
  const [, type, base64] = address.match(/^data:([^;]+);base64,(.*)$/s);
  return new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type });
}

// The link and photo part of an item's form. Pasting a link looks for a photo there.
function linkAndPhoto(item) {
  let photo; // undefined keeps what's saved, null removes it.
  let latest = 0;
  let working = Promise.resolve();
  const link = h("input", { name: "link", inputmode: "url", maxlength: 2000, autocomplete: "off", placeholder: "https://", value: item?.link });
  const picker = h("input", { type: "file", accept: "image/*", hidden: true });
  const image = h("img", { class: "photo", alt: "The item's photo" });
  const status = h("p", { class: "hint", role: "status" });
  const find = h("button", { type: "button" }, "Find from link");
  const choose = h("button", { type: "button", onclick: () => picker.click() }, "Upload a photo");
  const remove = h("button", { type: "button" }, "Remove photo");

  const show = (address, message = "") => {
    image.hidden = remove.hidden = !address;
    if (address) image.src = address;
    status.textContent = message;
  };
  // Runs one job at a time as far as the person can tell: a newer one wins.
  const update = (message, job) => {
    const turn = ++latest;
    status.textContent = message;
    working = job().then(
      (result) => {
        if (turn !== latest) return;
        if (result) show((photo = result));
        else status.textContent = "No photo found there. Some stores block this, so you can upload one instead.";
      },
      (error) => { if (turn === latest) status.textContent = error.message; },
    );
  };
  const search = () => {
    if (!link.value.trim()) return void (status.textContent = "Paste a link first.");
    update("Looking for a photo…", async () => {
      const found = (await api("POST", "photo-from-link", { link: link.value })).photo;
      return found && shrinkPhoto(dataToBlob(found));
    });
  };

  let searched = link.value;
  link.addEventListener("change", () => {
    if (link.value === searched || !link.value.trim()) return;
    searched = link.value;
    search();
  });
  find.addEventListener("click", search);
  picker.addEventListener("change", () => {
    const [file] = picker.files;
    if (file) update("Getting the photo ready…", () => shrinkPhoto(file));
    picker.value = "";
  });
  remove.addEventListener("click", () => { latest++; show((photo = null)); });
  show(item?.photo);

  return {
    fields: [
      field("Link (optional)", link, "From any store. The site looks for a photo there."),
      h("div", { class: "field", role: "group", "aria-label": "Photo" },
        h("div", { class: "photo-field" }, image, h("div", { class: "actions" }, find, choose, remove)), picker, status),
    ],
    // Waits for a photo that's still on its way.
    result: async () => { await working; return photo; },
  };
}

// ---------------------------------------------------------------- navigation

const ROUTES = [
  [/^\/$/, familyPage],
  [/^\/my-list$/, myListPage],
  [/^\/gifts$/, giftsPage],
  [/^\/chip-in$/, chipInPage],
  [/^\/settings$/, settingsPage],
  [/^\/family\/(\d+)$/, memberPage],
  [/^\/join$/, acceptInvitePage],
  [/^\/how-to$/, guidePage],
];

function go(path) {
  history.pushState(null, "", path);
  return render();
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='/']");
  if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  go(link.getAttribute("href"));
});
window.addEventListener("popstate", () => render());

function renderHeader() {
  const links = [["/", "Family"], ["/my-list", "My list"], ["/chip-in", "Chip in"], ["/gifts", "Gifts to give"], ["/settings", "Settings"]];
  header.replaceChildren(
    h("a", { class: "brand", href: "/" }, h("img", { src: "/icon.svg", alt: "", width: 28, height: 28 }), "Family Wishlists"),
    ...(me
      ? [h("nav", { "aria-label": "Main" }, links.map(([href, label]) =>
          h("a", { href, "aria-current": location.pathname === href ? "page" : null }, label))),
         h("a", { class: "how-to", href: "/how-to", "aria-current": location.pathname === "/how-to" ? "page" : null }, "How to")]
      : []),
  );
}

let renderCount = 0;
let rendering = 0;
async function render(options) {
  rendering++;
  try {
    await renderPage(options);
  } finally {
    rendering--;
    catchUp();
  }
}
async function renderPage({ keepPlace = false } = {}) {
  const current = ++renderCount;
  outdated = false;
  document.querySelectorAll("dialog").forEach((d) => d.close());

  let page;
  let title;
  try {
    const path = location.pathname;
    if (path === "/reset") [title, page] = await resetPage();
    else if (!me) [title, page] = path === "/join" || needsSetup ? await joinPage() : loginPage();
    else {
      const route = ROUTES.map(([pattern, build]) => [location.pathname.match(pattern), build]).find(([m]) => m);
      [title, page] = route
        ? await route[1](...route[0].slice(1))
        : ["Not found", [h("h1", {}, "There's nothing here"), h("p", {}, h("a", { href: "/" }, "Back to the family"))]];
    }
  } catch (error) {
    if (error.status === 401) return start();
    title = "Problem";
    page = [
      h("h1", {}, "That didn't load"),
      h("p", {}, error.message),
      h("button", { class: "primary", onclick: () => render() }, "Try again"),
    ];
  }
  if (current !== renderCount) return; // The person has already moved on.
  document.title = `${title} · Family Wishlists`;
  renderHeader();
  listen();
  const next = h("main", {}, page);
  if (keepPlace && location.pathname === "/gifts") keepOpen(next); // Checking off who paid shouldn't close the list.
  main.replaceChildren(...next.childNodes);
  if (!keepPlace) {
    window.scrollTo(0, 0);
    main.focus({ preventScroll: true });
  }
}
function keepOpen(next) {
  const opened = [...main.querySelectorAll("details")];
  [...next.querySelectorAll("details")].forEach((d, i) => { d.open = !!opened[i]?.open; });
}
const refresh = () => render({ keepPlace: true });

// ---------------------------------------------------------------- live updates

// The site says whenever a list changes, so reservations show up right away.
// Hidden tabs don't listen, and catch up when they're looked at again.
let live;
let outdated = false;
let catchUpTimer;

const livePage = () => ["/", "/my-list", "/chip-in", "/gifts"].includes(location.pathname) || location.pathname.startsWith("/family/");
function listen() {
  if (live && (!me || document.hidden)) {
    live.close();
    live = null;
  }
  if (!me || document.hidden || (live && live.readyState !== EventSource.CLOSED)) return;
  live = new EventSource("/api/live");
  // Anything could have changed while it wasn't connected.
  live.onopen = () => { outdated = true; catchUp(); };
  live.onmessage = ({ data }) => {
    const [, person] = location.pathname.match(/^\/family\/(\d+)$/) ?? [];
    if (person && person !== data) return;
    outdated = true;
    catchUp();
  };
}
document.addEventListener("visibilitychange", listen);
// The browser gives up for good after some errors, such as the site restarting.
setInterval(listen, 15_000);

// Waits for a good moment, so it never interrupts someone filling something in.
function catchUp() {
  clearTimeout(catchUpTimer);
  catchUpTimer = setTimeout(async () => {
    const busy = rendering || document.querySelector("dialog") || document.activeElement?.matches("input:not([type=checkbox]), textarea, select");
    if (!outdated || busy || !me || !livePage()) return;
    outdated = false;
    const current = renderCount;
    const { pathname, hash } = location;
    try {
      const route = ROUTES.map(([pattern, build]) => [pathname.match(pattern), build]).find(([m]) => m);
      const [title, page] = await route[1](...route[0].slice(1));
      // Someone who acted or moved on meanwhile already has something newer.
      if (current !== renderCount || pathname !== location.pathname || hash !== location.hash) return;
      if (document.querySelector("dialog")) return void (outdated = true);
      swapPage(title, page.filter(Boolean));
    } catch (error) {
      if (error.status === 401) start(); // Otherwise keep what's there, and try again next time.
    }
  }, 150);
}
document.addEventListener("focusout", () => outdated && catchUp());

// Replaces the page only if something on it is different, and keeps the
// person's place: what they had open, and the button they were on.
function swapPage(title, page) {
  const next = h("main", {}, page);
  keepOpen(next);
  const choices = (el) => [...el.querySelectorAll("select, input")].map((s) => `${s.value} ${s.checked}`).join("\n");
  const sameParts = main.childNodes.length === next.childNodes.length && [...main.childNodes].every((n, i) => n.isEqualNode(next.childNodes[i]));
  if (sameParts && choices(main) === choices(next)) return;
  const name = (el) => el.getAttribute("aria-label") ?? el.textContent;
  const focused = main.contains(document.activeElement) && main !== document.activeElement ? name(document.activeElement) : null;
  document.title = `${title} · Family Wishlists`;
  main.replaceChildren(...next.childNodes);
  if (focused) ([...main.querySelectorAll("a, button, summary")].find((el) => name(el) === focused) ?? main).focus({ preventScroll: true });
}

async function start() {
  try {
    ({ me, needsSetup = false } = await api("GET", "state"));
  } catch (error) {
    main.replaceChildren(
      h("h1", {}, "That didn't load"),
      h("p", {}, error.message),
      h("button", { class: "primary", onclick: start }, "Try again"),
    );
    return;
  }
  await render();
}

// ---------------------------------------------------------------- logging in

const usernameInput = (props) =>
  h("input", { name: "username", required: true, maxlength: 30, autocomplete: "username", autocapitalize: "none", spellcheck: "false", ...props });
const newPasswordFields = () => [
  field("Password", h("input", { name: "password", type: "password", required: true, minlength: 8, autocomplete: "new-password" }), "At least 8 characters."),
  field("Password again", h("input", { name: "repeat", type: "password", required: true, autocomplete: "new-password" })),
];
function matchingPassword(values) {
  if (values.password !== values.repeat) throw new Error("The two passwords don't match.");
  return values.password;
}

function loginPage() {
  return ["Log in", [
    h("section", { class: "gate" },
      paperBand("confetti", tag("h1", "Log in")),
      form(
        {
          submit: "Log in",
          onsubmit: async ({ username, password }) => {
            ({ me } = await api("POST", "login", { username, password }));
            await render();
          },
        },
        field("Username", usernameInput()),
        field("Password", h("input", { name: "password", type: "password", required: true, autocomplete: "current-password" })),
      ),
      h("p", { class: "hint" }, "New here, or forgot your password? Ask your family organizer for a link."),
    ),
  ]];
}

// For someone who already has an account and opens another family's invite.
async function acceptInvitePage() {
  const invite = location.hash.slice(1);
  const { name, joined } = await api("POST", "invite/lookup", { invite });
  if (joined) {
    history.replaceState(null, "", "/");
    return familyPage();
  }
  return ["Join a family", [
    h("section", { class: "gate" },
      paperBand("confetti", tag("h1", `Join ${name}?`)),
      h("p", {}, `You're logged in as ${me.name}. People in ${name} will see your profile and wishlist, and you'll see theirs.`),
      form({
        submit: `Join ${name}`,
        cancel: () => go("/"),
        onsubmit: async () => {
          await api("POST", "invite/join", { invite });
          await go("/");
          toast(`You're now in ${name}.`);
        },
      }),
    ),
  ]];
}

let hasAccount = false; // Chose "Log in" on the invite page.
async function joinPage() {
  const invite = location.hash.slice(1);
  if (hasAccount && !needsSetup) return loginPage();
  if (!needsSetup && !invite) {
    return ["Join", [
      h("h1", {}, "You need an invite link"),
      h("p", {}, "Ask your family organizer to send you theirs, or ", h("a", { href: "/" }, "log in"), " if you already have an account."),
    ]];
  }
  const family = needsSetup ? null : await api("POST", "invite/lookup", { invite });
  return ["Create your account", [
    h("section", { class: "gate" },
      paperBand("confetti", tag("h1", needsSetup ? "Set up your family" : `Join ${family.name}`)),
      needsSetup && h("p", {}, "This first account is the organizer: you'll invite everyone else and can reset forgotten passwords."),
      form(
        {
          submit: "Create account",
          onsubmit: async (values) => {
            const password = matchingPassword(values);
            ({ me } = await api("POST", "signup", {
              name: values.name,
              username: values.username,
              invite,
              familyName: values.familyName,
              password,
            }));
            needsSetup = false;
            await go("/settings");
            toast("You're in. Add your birthday and sizes next.");
          },
        },
        needsSetup && field("Family name", h("input", { name: "familyName", required: true, maxlength: 60, autocomplete: "off" }), "Like The Garcias. You can add more families later."),
        field("Your name", h("input", { name: "name", required: true, maxlength: 60, autocomplete: "name" }), "What the family calls you, like Grandma or Sam."),
        field("Username", usernameInput({ pattern: "[A-Za-z0-9._\\-]{2,30}" }), "You'll log in with this. Letters, numbers, dots and dashes, no spaces."),
        ...newPasswordFields(),
      ),
      !needsSetup && h("p", { class: "hint" }, "Already have an account? ",
        h("button", { type: "button", class: "link", onclick: () => { hasAccount = true; render(); } }, "Log in to join")),
    ),
  ]];
}

async function resetPage() {
  const token = location.hash.slice(1);
  const { username, name } = await api("POST", "reset/lookup", { token });
  return ["New password", [
    h("section", { class: "gate" },
      paperBand("confetti", tag("h1", "Choose a new password")),
      h("p", {}, `Hi ${name}. Your username is `, h("strong", {}, username), "."),
      form(
        {
          submit: "Save and log in",
          onsubmit: async (values) => {
            const password = matchingPassword(values);
            ({ me } = await api("POST", "reset", { token, password }));
            await go("/");
          },
        },
        h("input", { type: "hidden", name: "username", autocomplete: "username", value: username }),
        ...newPasswordFields(),
      ),
    ),
  ]];
}

// ---------------------------------------------------------------- family

const LABELS = { mom: "Mom", dad: "Dad", partner: "Partner" };

const familyTabs = (events) =>
  h("nav", { class: "switch tabs", "aria-label": "Family" },
    h("a", { href: "/", "aria-current": events ? null : "page" }, "People"),
    h("a", { href: "/#events", "aria-current": events ? "page" : null }, "Events"));

// The year ahead, with a check for everyone you have a gift ready for.
async function eventsPage() {
  const [{ members }, { gifts }] = await Promise.all([api("GET", "family"), api("GET", "gifts")]);
  const others = members.filter((m) => m.id !== me.id);
  const giftsFor = (event, person) =>
    gifts.filter((g) => g.owner.id === person.id && g.occasion === event.occasion && g.delivered &&
      (!g.givenAt || g.givenAt > event.date.getTime() - 30 * 86400_000));
  const aboutOne = (event) => ["Birthday", "Anniversary"].includes(event.occasion);
  const count = (e) => (e.count > 0 ? (e.occasion === "Birthday" ? `, turning ${e.count}` : `, ${plural(e.count, "year")}`) : "");
  const line = (event) => {
    if (event.occasion === "Christmas") return h("a", { href: "/gifts#christmas" }, "See who you have a gift for");
    return event.people.map((p) => {
      const ready = giftsFor(event, p);
      return h("p", { class: ready.length ? "ready" : "quiet" },
        !aboutOne(event) && h("a", { href: `/family/${p.id}` }, p.name), !aboutOne(event) && ": ",
        ready.length ? `✓ ${ready.map((g) => g.name).join(", ")}` : "No gift ready yet");
    });
  };
  const events = comingUp(others);

  return ["Events", [
    h("h1", {}, "Family"),
    familyTabs(true),
    events.length
      ? h("ul", { class: "items" }, events.map((e) =>
          h("li", { class: "item" },
            h("div", { class: "item-text" },
              h("h3", {}, aboutOne(e) ? h("a", { href: `/family/${e.people[0].id}` }, e.name) : e.name),
              line(e)),
            h("p", { class: "when" }, h("strong", {}, countdown(e.days)),
              ` ${MONTHS[e.date.getMonth()]} ${e.date.getDate()}${count(e)}`))))
      : h("div", { class: "empty" }, h("p", {}, "Nothing coming up yet.")),
    h("p", { class: "hint" }, "To see Mother's Day, Father's Day or Valentine's Day here, open someone's page and choose what they are to you."),
  ]];
}

// Only the viewer sees these, since someone's dad is another person's partner.
function labelPicker(member) {
  const toggle = (label) => () =>
    attempt(async () => {
      const on = !member.labels.includes(label);
      const labels = on ? [...member.labels, label] : member.labels.filter((l) => l !== label);
      await api("PUT", `members/${member.id}/labels`, { labels });
      await refresh();
      toast(on ? `${member.name} is labeled ${LABELS[label]}.` : "Label removed.");
    });
  return h("section", {},
    h("h2", {}, `${member.name} is my`),
    h("div", { class: "switch", role: "group", "aria-label": `${member.name} is my` },
      Object.entries(LABELS).map(([label, name]) =>
        h("button", { type: "button", "aria-pressed": String(member.labels.includes(label)), onclick: toggle(label) }, name))),
    member.labels.includes("partner") && anniversaryForm(member),
    h("p", { class: "hint" }, "Only you see this. It adds days like Father's Day to your Events."));
}

function anniversaryForm(member) {
  const { month, day, year } = member.anniversary ?? {};
  return form(
    {
      submit: "Save anniversary",
      onsubmit: async (values) => {
        await api("PUT", `members/${member.id}/anniversary`, values);
        await refresh();
        toast(values.month ? "Anniversary saved. It's in your Events." : "Anniversary cleared.");
      },
    },
    h("fieldset", {}, h("legend", {}, "Anniversary (optional)"), dateFields(["month", "day", "year"], [month, day, year])),
  );
}

async function familyPage() {
  if (location.hash === "#events") return eventsPage();
  const { families, members } = await api("GET", "family");
  const daysAway = (m) => nextBirthday(m)?.days ?? Infinity;
  members.sort((a, b) => daysAway(a) - daysAway(b) || a.name.localeCompare(b.name));

  return ["Family", [
    h("h1", {}, "Family"),
    familyTabs(false),
    h("p", { class: "quiet" }, "Next birthday first."),
    h("ul", { class: "gifts" }, members.map((m) => {
      const own = m.id === me.id;
      return h("li", {},
        h("a", { class: "gift", href: own ? "/my-list" : `/family/${m.id}` },
          paperBand(m.paper, tag("h2", own ? `${m.name} (you)` : m.name)),
          h("div", { class: "gift-facts" },
            m.birthMonth
              ? h("p", {}, h("strong", {}, birthdayCountdown(m)), ` ${birthdayDate(m)}`)
              : h("p", { class: "quiet" }, "No birthday added yet"),
            h("p", { class: "quiet" },
              m.wishes === 0 ? "Nothing on the list yet"
                : own ? `${plural(m.wishes, "wish", "wishes")} on your list`
                : m.available === 0 ? `${plural(m.wishes, "wish", "wishes")}, all reserved`
                : `${plural(m.wishes, "wish", "wishes")}, ${m.available} still available`),
          ),
        ),
      );
    })),
    !families.length && !me.isAdmin && h("p", {}, "You're not in a family yet. Ask your family organizer for an invite link."),
    members.length === 1 && me.isAdmin &&
      h("p", {}, "It's just you so far. ", h("a", { href: "/settings" }, "Get the invite link"), " to bring in the rest of the family."),
  ]];
}

function birthdayLine(person) {
  if (!person.birthMonth) return "No birthday added yet";
  const next = nextBirthday(person);
  const turning = next.turning > 0 ? `, turning ${next.turning}` : "";
  return `${birthdayDate(person)}${turning} · ${birthdayCountdown(person).toLowerCase()}`;
}

// Month, day and optional year. Empty means no date.
function dateFields(names, [month, day, year]) {
  const select = h("select", { name: names[0] }, h("option", { value: "" }, "Month"), MONTHS.map((m, i) => h("option", { value: String(i + 1) }, m)));
  select.value = month ?? "";
  return h("div", { class: "row" },
    field("Month", select),
    field("Day", h("input", { name: names[1], inputmode: "numeric", pattern: "[0-9]{1,2}", value: day })),
    field("Year (optional)", h("input", { name: names[2], inputmode: "numeric", pattern: "[0-9]{4}", value: year })));
}

function sizeList(sizes) {
  const rows = [["Shirt", sizes.shirt], ["Pants", sizes.pants], ["Shoe", sizes.shoe], ["Also", sizes.notes]].filter(([, v]) => v);
  if (!rows.length) return h("p", { class: "quiet" }, "No sizes added yet.");
  return h("dl", { class: "sizes" }, rows.map(([label, value]) => h("div", { class: label === "Also" ? "wide" : null }, h("dt", {}, label), h("dd", {}, value))));
}

async function memberPage(id) {
  if (Number(id) === me.id) return myListPage();
  const { member, items } = await api("GET", `members/${id}`);
  const wishes = items.filter((i) => i.wanted);

  const reserve = (item, count) =>
    attempt(async () => {
      await api("POST", `items/${item.id}/reserve`, { count });
      await refresh();
      toast(count > 1 ? `Reserved ${count}. They're on your Gifts to give list.` : "Reserved. It's on your Gifts to give list.");
    });
  // Asks how many only when there's more than one to pick from.
  const askReserve = (item) => () => {
    if (item.left === 1) return reserve(item, 1);
    openDialog(`Reserve ${item.name}`, (close) =>
      form(
        { submit: "Reserve", cancel: close, onsubmit: ({ count }) => { close(); return reserve(item, Number(count)); } },
        field("How many?", h("input", { name: "count", type: "number", min: 1, max: item.left, required: true, value: 1 }), `${item.left} left to reserve.`),
      ),
    );
  };
  const release = (item) => () =>
    attempt(async () => {
      await api("POST", `items/${item.id}/release`);
      await refresh();
      toast("No longer reserved.");
    });
  const poolActions = ({ pool, ...item }) => [
    pool.left > 0 && h("span", { class: "quiet" }, `${money(pool.raised)} of ${money(pool.total)} chipped in`),
    pool.mine > 0 && h("a", { class: "status mine", href: "/gifts" }, `You're in for ${money(pool.mine)}`),
    !pool.left && !pool.mine && h("span", { class: "status" }, "Reserved"),
    pool.left > 0 && !pool.mine &&
      h("button", { class: "primary", onclick: () => chipInDialog(item, pool), "aria-label": `Chip in for ${item.name}` }, "Chip in"),
  ];
  const actions = (item) => [
    item.pool && poolActions(item),
    !item.pool && item.canChipIn &&
      h("button", { onclick: () => chipInDialog(item), "aria-label": `Chip in for ${item.name}` }, "Chip in"),
    item.wanted > 1 && item.left > 0 && h("span", { class: "quiet" }, `${item.left} of ${item.wanted} left`),
    item.mine > 0 && h("span", { class: "status mine" }, item.wanted > 1 ? `${item.mine} reserved by you` : "Reserved by you"),
    item.status === "taken" && !item.pool && h("span", { class: "status" }, item.wanted > 1 ? `All ${item.wanted} reserved` : "Reserved"),
    item.left > 0 &&
      h("button", { class: "primary", onclick: askReserve(item), "aria-label": `${item.mine ? "Reserve more" : "Reserve"} ${item.name}` }, item.mine ? "Reserve more" : "Reserve"),
    item.canRelease && h("button", { onclick: release(item), "aria-label": `Un-reserve ${item.name}` }, "Un-reserve"),
  ];

  return [member.name, [
    paperBand(member.paper, tag("h1", member.name, birthdayLine(member))),
    h("section", {}, h("h2", {}, "Sizes"), sizeList(member.sizes)),
    member.general && h("section", {}, h("h2", {}, "General"), h("p", { class: "general" }, member.general)),
    h("section", {},
      h("h2", {}, "Wishlist"),
      wishes.length
        ? h("ul", { class: "items" }, wishes.map((item) =>
            h("li", { class: `item ${item.status}` },
              itemText(item),
              h("div", { class: "item-actions" },
                actions(item),
              ),
            )))
        : h("p", { class: "quiet" }, `${member.name} hasn't added anything yet.`),
      wishes.length > 0 && h("p", { class: "hint" }, `${member.name} can't see what's reserved.`),
    ),
    givenList(items),
    labelPicker(member),
  ]];
}

// Joins a shared gift, or changes how much someone is in for.
function chipInDialog({ id, itemId = id, name, price }, pool) {
  const left = pool ? pool.left + pool.mine : price;
  openDialog(pool?.mine ? "Change your amount" : `Chip in for ${name}`, (close) =>
    form(
      {
        submit: pool?.mine ? "Save" : "Chip in",
        cancel: close,
        onsubmit: async ({ amount }) => {
          const { full } = await api("PUT", `items/${itemId}/contribution`, { amount });
          await refresh();
          toast(full ? "That covers it! See who's ordering on your Gifts to give list." : "You're in. It's on your Gifts to give list.");
        },
      },
      field("How much?", moneyInput("amount", pool?.mine, { required: true }), `Up to ${money(left)}. You don't pay anything now.`),
      h("p", { class: "hint" }, "Once the full amount is covered, one of you orders it and the others pay them back. Everyone who chips in can see each other's names and amounts."),
    ),
  );
}

function givenList(items) {
  const given = items.filter((i) => i.given);
  return given.length > 0 &&
    h("details", {}, h("summary", {}, `Already given (${given.length})`),
      h("ul", { class: "plain" }, given.map((i) => h("li", {}, i.name, i.given > 1 && ` × ${i.given}`))));
}

// ---------------------------------------------------------------- my list

const SPLIT_FROM = 100; // Dollars.

function itemDialog(item) {
  const extras = linkAndPhoto(item);
  const quantity = h("input", { name: "quantity", type: "number", min: 1, max: 99, required: true, value: item?.wanted ?? 1 });
  const price = moneyInput("price", item?.price);
  const split = h("input", { name: "split", type: "checkbox", id: "f-split" });
  split.checked = !!item?.split;
  // Turns itself on for bigger gifts, until the person chooses for themselves.
  let chosen = !!item;
  split.addEventListener("change", () => { chosen = true; });
  const suggest = () => {
    const amount = Number(price.value.replace(/[$,\s]/g, ""));
    split.disabled = !(amount > 0) || Number(quantity.value) > 1;
    if (split.disabled) split.checked = false;
    else if (!chosen) split.checked = amount >= SPLIT_FROM;
  };
  price.addEventListener("input", suggest);
  quantity.addEventListener("input", suggest);
  suggest();
  openDialog(item ? "Edit item" : "Add to your list", (close) =>
    form(
      {
        submit: item ? "Save" : "Add item",
        cancel: close,
        onsubmit: async (values) => {
          const body = { ...values, split: split.checked, photo: await extras.result() };
          if (item) await api("PUT", `items/${item.id}`, body);
          else await api("POST", "items", body);
          await refresh();
          toast(item ? "Saved." : "Added to your list.");
        },
      },
      field("Name", h("input", { name: "name", required: true, maxlength: 120, autocomplete: "off", value: item?.name })),
      field("Description", h("textarea", { name: "description", rows: 3, maxlength: 1000, value: item?.description }), "Color, size, or anything that helps someone get the right one."),
      field("Quantity", quantity, "If you'd like more than one, different people can each reserve some."),
      field("Price (optional)", price, "In dollars, for one."),
      h("div", { class: "field" },
        h("label", { class: "check", for: "f-split" }, split, "Let people chip in together"),
        h("p", { class: "hint" }, `Several people can split the cost. Needs a price and a quantity of 1, and turns on by itself from ${money(SPLIT_FROM * 100)}.`)),
      ...extras.fields,
    ),
  );
}

async function myListPage() {
  const { items } = await api("GET", `members/${me.id}`);
  const wishes = items.filter((i) => i.wanted);
  const remove = (item) => attempt(async () => {
    const { bought } = await api("GET", `items/${item.id}/bought`);
    confirmDialog({
      title: bought ? "Someone already bought this for you" : "Remove this item?",
      body: bought
        ? `“${item.name}” is waiting to be given to you. It's best to leave it on your list and act surprised.`
        : `“${item.name}” will come off your list. Someone may have reserved it for you.`,
      confirm: bought ? "Remove anyway" : "Remove",
      cancel: bought ? "Keep on my list" : "Cancel",
      danger: true,
      run: async () => {
        await api("DELETE", `items/${item.id}`);
        await refresh();
        toast("Removed from your list.");
      },
    });
  });

  return ["My list", [
    h("div", { class: "title-row" }, h("h1", {}, "My list"), h("button", { class: "primary", onclick: () => itemDialog() }, "Add item")),
    wishes.length
      ? h("ul", { class: "items" }, wishes.map((item) =>
          h("li", { class: "item" },
            itemText(item, item.split && h("p", { class: "quiet" }, "People can chip in")),
            h("div", { class: "item-actions" },
              h("button", { onclick: () => itemDialog(item), "aria-label": `Edit ${item.name}` }, "Edit"),
              h("button", { onclick: () => remove(item), "aria-label": `Remove ${item.name}` }, "Remove")),
          )))
      : h("div", { class: "empty" }, h("p", {}, "Your list is empty. Add something you'd love, from any store or none at all.")),
    wishes.length > 0 && h("p", { class: "hint" }, "The family can reserve things from your list. You won't see which, so it stays a surprise."),
    givenList(items),
  ]];
}

// ---------------------------------------------------------------- gifts I'm giving

// "Ready to give" is stored as "delivered" on the server.
const GIFT_TABS = ["reserved", "ready", "christmas"];

async function giftsPage() {
  const { gifts, occasions } = await api("GET", "gifts");
  const given = gifts.filter((g) => g.givenAt);
  const ready = gifts.filter((g) => g.delivered && !g.givenAt);
  const reserved = gifts.filter((g) => !g.delivered);
  // The tab is in the address, so going back and refreshing keep it.
  const tab = GIFT_TABS.find((t) => location.hash === `#${t}`) ?? "reserved";
  const tabLink = (id, label) => h("a", { href: `/gifts#${id}`, "aria-current": tab === id ? "page" : null }, label);
  const build = {
    reserved: () => reservedTab(reserved, occasions),
    ready: () => readyTab(ready, given, occasions),
    christmas: () => christmasTab(gifts),
  };

  return ["Gifts to give", [
    h("h1", {}, "Gifts to give"),
    h("p", { class: "lead" }, "Only you can see this page. If you chip in for a gift, the others chipping in see that one too."),
    h("nav", { class: "switch tabs", "aria-label": "Gifts to give" },
      tabLink("reserved", `Reserved (${reserved.length})`),
      tabLink("ready", `Ready to give (${ready.length})`),
      tabLink("christmas", "Christmas")),
    ...(await build[tab]()),
  ]];
}

// Changes a gift, then offers to undo it if there's a way back.
const changeGift = (gift, action, message, { body, undo } = {}) =>
  attempt(async () => {
    await api("POST", `gifts/${gift.id}/${action}`, body);
    await refresh();
    toast(message, undo && { label: "Undo", run: () => changeGift(gift, undo, "Undone.") });
  });

function occasionSelect(occasions, value, props) {
  const select = h("select", { name: "occasion", ...props },
    h("option", { value: "" }, "No occasion"),
    occasions.map((o) => h("option", { value: o }, o)));
  select.value = value;
  return select;
}

// One group per person, next birthday first.
function giftsByPerson(gifts, actions) {
  const people = [...new Map(gifts.map((g) => [g.owner.id, g.owner])).values()].sort(
    (a, b) => (nextBirthday(a)?.days ?? Infinity) - (nextBirthday(b)?.days ?? Infinity) || a.name.localeCompare(b.name),
  );
  return people.map((person) =>
    h("section", {},
      h("h2", { class: "person" }, h("span", { class: `swatch paper-${person.paper}` }),
        person.visible ? h("a", { href: `/family/${person.id}` }, person.name) : person.name,
        person.birthMonth && h("small", {}, `${birthdayDate(person)} · ${birthdayCountdown(person).toLowerCase()}`)),
      h("ul", { class: "items" }, gifts.filter((g) => g.owner.id === person.id).map((gift) =>
        h("li", { class: "item" },
          itemText(gift,
            gift.surprise && h("p", { class: "quiet" }, "Not from their list"),
            gift.pool?.people && poolDetails(gift),
            !gift.removed && gift.tooMany && !gift.givenAt &&
              h("p", { class: "notice" }, `${person.name} now wants ${gift.tooMany.wanted}, but the family has reserved ${gift.tooMany.reserved}.`),
            gift.removed && h("p", { class: "notice" }, `${person.name} has since taken this off their list.`)),
          h("div", { class: "item-actions" }, actions(gift)),
        ))),
    ));
}

const changeGroup = (path, body, message, method = "PUT") =>
  attempt(async () => {
    await api(method, path, body);
    await refresh();
    toast(message);
  });

// Who's chipping in for a gift, what happens next, and who still owes what.
function poolDetails(gift) {
  const { pool } = gift;
  const { orderer } = pool;
  const me = pool.people.find((p) => p.me);
  const next = !orderer
    ? `${money(pool.raised)} of ${money(pool.total)} chipped in, ${money(pool.left)} to go.`
    : orderer.me
      ? pool.ordered || gift.delivered ? "You ordered this one." : "It's covered, and you're the one ordering it."
      : `${orderer.name} ${pool.ordered || gift.delivered ? "ordered this one" : "is ordering this one"}. ${me.paid ? `You've paid them back.` : `You owe them ${money(me.amount)}.`}`;
  return h("div", { class: "pool" },
    h("p", { class: "next" }, next),
    !orderer && gift.price && gift.price !== pool.total &&
      h("p", { class: "notice" }, `${gift.owner.name} now has the price as ${money(gift.price)}.`),
    h("ul", { class: "plain" }, pool.people.map((p) => {
      const line = `${p.me ? "You" : p.name}: ${money(p.amount)}`;
      if (!orderer) return h("li", {}, line);
      if (p.ordering) return h("li", {}, line, h("span", { class: "quiet" }, " (ordering)"));
      if (!orderer.me || !p.id) return h("li", {}, line, p.paid && h("span", { class: "quiet" }, " (paid back)"));
      const box = h("input", { type: "checkbox", onchange: () => changeGroup(`pools/${pool.id}/paid/${p.id}`, { paid: box.checked }, box.checked ? `${p.name} has paid you back.` : `${p.name} hasn't paid you back yet.`) });
      if (p.paid) box.setAttribute("checked", "");
      return h("li", {}, h("label", { class: "check" }, box, `${line}, paid you back`));
    })));
}

// What someone can do with a shared gift before it's ready to give.
function poolActions(gift, haveIt) {
  const { pool } = gift;
  const pullOut = () =>
    confirmDialog({
      title: "Pull out of this gift?",
      body: gift.surprise && pool.people.length === 1 ? "You're the only one in, so this deletes the gift." : `Your ${money(pool.mine)} goes back to being needed${pool.orderer ? ", and nobody orders it until it's covered again" : ""}.`,
      confirm: "Pull out",
      danger: true,
      run: async () => { await api("DELETE", `items/${gift.itemId}/contribution`); await refresh(); toast("You're no longer chipping in."); },
    });
  const changeTotal = () =>
    openDialog("Change the total", (close) =>
      form(
        {
          submit: "Save",
          cancel: close,
          onsubmit: async ({ total }) => {
            await api("PUT", `pools/${pool.id}/total`, { total });
            await refresh();
            toast("Total changed.");
          },
        },
        field("Total", moneyInput("total", pool.total, { required: true }), "For when the price changed, or to cover tax and shipping."),
      ));
  const named = (label, props) => h("button", { "aria-label": `${label}: ${gift.name}`, ...props }, label);
  return [
    pool.orderer?.me && !pool.ordered && named("I've ordered it", { class: "primary", onclick: () => changeGroup(`pools/${pool.id}/ordered`, {}, "Marked as ordered. The others can see it's time to pay you back.", "POST") }),
    pool.orderer?.me && named("I have it", { class: pool.ordered ? "primary" : null, onclick: () => haveIt(gift) }),
    pool.orderer?.me && pool.ordered && named("Not ordered yet", { onclick: () => changeGroup(`pools/${pool.id}/not-ordered`, {}, "Marked as not ordered yet.", "POST") }),
    pool.orderer && !pool.orderer.me && !pool.locked &&
      named("I'll order it instead", { onclick: () => changeGroup(`pools/${pool.id}/orderer`, {}, "You're now the one ordering it.", "POST") }),
    !pool.orderer && !gift.removed && named("Change amount", { onclick: () => chipInDialog(gift, pool) }),
    !pool.orderer && !gift.removed && named("Change total", { onclick: changeTotal }),
    gift.surprise && !pool.locked && named("Edit", { onclick: () => surpriseDialog({ gift }) }),
    !pool.locked && named("Pull out", { onclick: pullOut }),
  ];
}

function reservedTab(gifts, occasions) {
  const haveIt = (gift) =>
    openDialog("Do you have it now?", (close) =>
      form(
        {
          submit: "Yes, I have it",
          cancel: close,
          onsubmit: ({ occasion }) => {
            close();
            return changeGift(gift, "delivered", "Moved to Ready to give.", { body: { occasion }, undo: "not-delivered" });
          },
        },
        h("p", {}, `“${gift.name}” moves to your Ready to give tab until you give it to ${gift.owner.name}.`),
        field("What's it for?", occasionSelect(occasions, ""), "You can change this later."),
      ),
    );
  if (!gifts.length) {
    return [h("div", { class: "empty" }, h("p", {}, "Nothing reserved right now. ", h("a", { href: "/" }, "Pick someone"), " and look through their list."))];
  }
  return giftsByPerson(gifts, (gift) => gift.pool ? poolActions(gift, haveIt) : [
    h("button", { class: "primary", onclick: () => haveIt(gift), "aria-label": `I have it: ${gift.name}` }, "I have it"),
    h("button", { onclick: () => changeGift(gift, "release", "No longer reserved."), "aria-label": `Un-reserve ${gift.name}` }, "Un-reserve"),
  ]);
}

// Adds or edits a gift that isn't from anyone's list.
// It can be a shared one, which others find on the Chip in page.
const surpriseDialog = ({ occasions, gift, shared = false }) =>
  attempt(async () => {
    const people = (await api("GET", "family")).members.filter((m) => m.id !== me.id);
    if (!people.length) return toast("There's nobody else in your family here yet.");
    const who = h("select", { name: "ownerId", required: true },
      h("option", { value: "" }, "Choose someone"),
      people.map((p) => h("option", { value: String(p.id) }, p.name)));
    who.value = gift ? String(gift.owner.id) : "";
    const extras = linkAndPhoto(gift);

    const intro = h("p", {});
    const share = h("input", { type: "checkbox", id: "f-share" });
    share.checked = shared;
    const price = moneyInput("price");
    const amount = moneyInput("amount");
    const cost = h("div", { class: "row" }, field("Price", price), field("Your part", amount));
    const occasion = !gift?.pool && field("What's it for?", occasionSelect(occasions, gift?.occasion ?? ""));
    const update = () => {
      cost.hidden = !share.checked;
      price.required = amount.required = share.checked;
      if (occasion) occasion.hidden = share.checked;
      intro.textContent = share.checked
        ? "For something that isn't on their list. Everyone who can see them can chip in, but they can't see it."
        : "For something that isn't on their list. Only you can see it until you give it.";
    };
    share.addEventListener("change", update);
    update();

    openDialog(gift ? "Edit gift" : "Add a gift", (close) => [
      !gift && intro,
      form(
        {
          submit: gift ? "Save" : "Add gift",
          cancel: close,
          onsubmit: async (values) => {
            const body = { ...values, ownerId: Number(values.ownerId), photo: await extras.result() };
            if (gift?.pool) await api("PUT", `pools/${gift.pool.id}/item`, body);
            else if (gift) await api("PUT", `gifts/${gift.id}`, body);
            else await api("POST", share.checked ? "pools" : "gifts", body);
            await refresh();
            toast(gift ? "Saved." : share.checked ? "Added to Chip in, where others can join." : "Added to Ready to give.");
          },
        },
        !gift?.pool && field("Who's it for?", who),
        field("Name", h("input", { name: "name", required: true, maxlength: 120, autocomplete: "off", value: gift?.name })),
        field("Notes (optional)", h("textarea", { name: "description", rows: 2, maxlength: 1000, value: gift?.description })),
        !gift && h("div", { class: "field" }, h("label", { class: "check", for: "f-share" }, share, "Let others chip in")),
        !gift && cost,
        ...extras.fields,
        occasion,
      ),
    ].filter(Boolean));
  });

// Gifts for other people that still need money, on their lists or not.
async function chipInPage() {
  const [{ pools }, { occasions }] = await Promise.all([api("GET", "pools"), api("GET", "gifts")]);
  return ["Chip in", [
    h("div", { class: "title-row" }, h("h1", {}, "Chip in"),
      h("button", { class: "primary", onclick: () => surpriseDialog({ occasions, shared: true }) }, "Start a shared gift")),
    h("p", { class: "lead" }, "Gifts that aren't fully covered yet. Nobody sees the ones for themselves."),
    ...(pools.length
      ? giftsByPerson(pools, (gift) => [
          !gift.pool.mine && h("span", { class: "quiet" }, `${money(gift.pool.raised)} of ${money(gift.pool.total)} chipped in`),
          gift.pool.mine
            ? poolActions(gift)
            : h("button", { class: "primary", onclick: () => chipInDialog(gift, gift.pool), "aria-label": `Chip in for ${gift.name}` }, "Chip in"),
        ])
      : [h("div", { class: "empty" }, h("p", {}, "Nothing needs chipping in right now. Start a shared gift, or select Chip in on something from ", h("a", { href: "/" }, "someone's list"), "."))]),
  ]];
}

function readyTab(gifts, given, occasions) {
  const remove = (gift) =>
    confirmDialog({
      title: "Delete this gift?",
      body: `“${gift.name}” isn't on ${gift.owner.name}'s list, so this deletes it for good.`,
      confirm: "Delete",
      danger: true,
      run: async () => { await api("DELETE", `gifts/${gift.id}`); await refresh(); toast("Deleted."); },
    });
  const give = (gift) =>
    confirmDialog({
      title: `Has ${gift.owner.name} been given it?`,
      body: gift.surprise
        ? `“${gift.name}” will show as given on ${gift.owner.name}'s page, so wait until they've opened it.`
        : `“${gift.name}”${gift.count > 1 ? ` (${gift.count})` : ""} comes off ${gift.owner.name}'s wishlist and shows there as given, so wait until they've opened it.`,
      confirm: "Yes, given",
      run: () => changeGift(gift, "given", "Marked as given.", { undo: "not-given" }),
    });
  const label = (gift) => (event) =>
    attempt(async () => {
      const occasion = event.target.value;
      await api("PUT", `gifts/${gift.id}/occasion`, { occasion });
      toast(occasion ? `Labeled for ${occasion}.` : "Label removed.");
    });
  return [
    h("div", { class: "actions" }, h("button", { type: "button", onclick: () => surpriseDialog({ occasions }) }, "Add a gift that's not on a list")),
    ...(gifts.length
      ? giftsByPerson(gifts, (gift) => gift.pool && !gift.pool.orderer.me ? [h("span", { class: "status" }, `${gift.pool.orderer.name} has it`)] : [
          occasionSelect(occasions, gift.occasion, { "aria-label": `Occasion for ${gift.name}`, onchange: label(gift) }),
          h("button", { class: "primary", onclick: () => give(gift), "aria-label": `Mark ${gift.name} as given` }, "Given"),
          gift.surprise && !gift.pool
            ? [
                h("button", { onclick: () => surpriseDialog({ occasions, gift }), "aria-label": `Edit ${gift.name}` }, "Edit"),
                h("button", { onclick: () => remove(gift), "aria-label": `Delete ${gift.name}` }, "Delete"),
              ]
            : h("button", { onclick: () => changeGift(gift, "not-delivered", "Moved back to Reserved."), "aria-label": `Move ${gift.name} back to reserved` }, "Move back"),
        ])
      : [h("div", { class: "empty" }, h("p", {}, "Nothing here yet. Once you have something you reserved, select I have it and it shows up here."))]),
    given.length > 0 &&
      h("details", {}, h("summary", {}, `Gifts you've given (${given.length})`),
        h("ul", { class: "plain" }, given.map((g) =>
          h("li", {}, g.name, g.count > 1 && ` × ${g.count}`, h("span", { class: "quiet" }, ` for ${g.owner.name}${g.occasion ? `, ${g.occasion}` : ""}`), g.pool && poolDetails(g))))),
  ];
}

// Checks off everyone you have a Christmas gift ready for.
async function christmasTab(gifts) {
  const { members } = await api("GET", "family");
  const start = christmasSeasonStart();
  const ready = gifts.filter((g) => g.occasion === "Christmas" && g.delivered && (!g.givenAt || g.givenAt >= start));
  const people = members.filter((m) => m.id !== me.id).map((m) => ({ ...m, gifts: ready.filter((g) => g.owner.id === m.id) }));
  const done = people.filter((p) => p.gifts.length).length;
  if (!people.length) return [h("div", { class: "empty" }, h("p", {}, "Nobody else is here yet."))];

  return [
    h("section", {},
      h("h2", {}, done === people.length ? "Everyone has a gift" : `${done} of ${plural(people.length, "person", "people")} covered`),
      h("ul", { class: "items checklist" }, people.map((p) =>
        h("li", { class: `item ${p.gifts.length ? "done" : ""}` },
          h("span", { class: "tick", role: "img", "aria-label": p.gifts.length ? "Done" : "Not yet" }, p.gifts.length ? "✓" : ""),
          h("div", { class: "item-text" },
            h("h3", {}, h("a", { href: `/family/${p.id}` }, p.name)),
            h("p", { class: "quiet" }, p.gifts.length ? p.gifts.map((g) => g.name).join(", ") : "Nothing yet"))))),
      h("p", { class: "hint" }, "A name is checked off once a gift for them is ready to give and labeled Christmas. The list starts fresh every October 1.")),
  ];
}

// ---------------------------------------------------------------- how to

// Turns "[Settings](/settings)" in the guide's text into a link.
const withLinks = (text) =>
  text.split(/(\[[^\]]+\]\([^)]+\))/).map((part) => {
    const link = part.match(/^\[(.+)\]\((.+)\)$/);
    return link ? h("a", { href: link[2] }, link[1]) : part;
  });

function guidePage() {
  return ["How to", [
    h("h1", {}, "How to"),
    h("div", { class: "guide" }, GUIDE.filter((s) => !s.organizer || me.isAdmin).map((s) =>
      h("section", {},
        h("h2", {}, s.title),
        s.steps.length > 1
          ? h(s.organizer ? "ul" : "ol", {}, s.steps.map((step) => h("li", {}, withLinks(step))))
          : h("p", {}, withLinks(s.steps[0])),
        s.note && h("p", { class: "quiet" }, withLinks(s.note))))),
  ]];
}

// ---------------------------------------------------------------- settings

function linkDialog(title, explanation, link) {
  openDialog(title, (close) => {
    const input = h("input", { name: "share", readonly: true, value: link, onfocus: (e) => e.target.select() });
    return [
      h("p", {}, explanation),
      field("Link", input),
      h("div", { class: "actions" },
        h("button", { class: "primary", type: "button", onclick: async (e) => {
          try {
            await navigator.clipboard.writeText(link);
            e.target.textContent = "Copied";
          } catch {
            input.focus();
          }
        } }, "Copy link"),
        h("button", { type: "button", onclick: close }, "Done")),
    ];
  });
}

async function settingsPage() {
  const s = me.sizes;
  const sizeInput = (name, value) => h("input", { name, maxlength: 40, autocomplete: "off", value });

  const profile = form(
    {
      submit: "Save",
      onsubmit: async (v) => {
        ({ me } = await api("PUT", "me", {
          name: v.name, birthMonth: v.birthMonth, birthDay: v.birthDay, birthYear: v.birthYear, paper: v.paper, general: v.general,
          sizes: { shirt: v.shirt, pants: v.pants, shoe: v.shoe, notes: v.notes },
        }));
        toast("Saved.");
      },
    },
    field("Name", h("input", { name: "name", required: true, maxlength: 60, value: me.name })),
    h("fieldset", {}, h("legend", {}, "Birthday"),
      dateFields(["birthMonth", "birthDay", "birthYear"], [me.birthMonth, me.birthDay, me.birthYear])),
    h("fieldset", {}, h("legend", {}, "Sizes"),
      h("div", { class: "row" },
        field("Shirt", sizeInput("shirt", s.shirt)),
        field("Pants", sizeInput("pants", s.pants)),
        field("Shoe", sizeInput("shoe", s.shoe))),
      field("Other sizes", h("textarea", { name: "notes", rows: 2, maxlength: 500, value: s.notes }), "Ring, hat, dress, or a note like “size up in sweaters”.")),
    field("General", h("textarea", { name: "general", rows: 4, maxlength: 1000, value: me.general }), "Things you're into, for anyone who needs gift ideas: hobbies, genres, movie series, favorite brands."),
    h("fieldset", {}, h("legend", {}, "Your wrapping paper"),
      h("div", { class: "papers" }, PAPERS.map((p) =>
        h("label", { class: "paper-choice" }, h("input", { type: "radio", name: "paper", value: p, checked: p === me.paper }), h("span", { class: `swatch paper-${p}` }), p)))),
  );

  const password = form(
    {
      submit: "Change password",
      onsubmit: async (values, element) => {
        const next = matchingPassword(values);
        await api("PUT", "me/password", {
          password: values.current,
          newPassword: next,
        });
        element.reset();
        toast("Password changed. Other devices are logged out.");
      },
    },
    field("Current password", h("input", { name: "current", type: "password", required: true, autocomplete: "current-password" })),
    ...newPasswordFields(),
  );

  return ["Settings", [
    h("h1", {}, "Settings"),
    h("section", {}, h("h2", {}, "About you"), profile),
    me.isAdmin && (await organizerSection()),
    h("section", {}, h("h2", {}, "Your account"),
      h("p", {}, "You log in as ", h("strong", {}, me.username), "."),
      h("details", {}, h("summary", {}, "Change password"), password),
      h("button", { onclick: () => attempt(async () => { await api("POST", "logout"); me = null; await go("/"); }) }, "Log out")),
  ]];
}

function familyNameDialog(family) {
  openDialog(family ? `Rename ${family.name}` : "Add a family", (close) =>
    form(
      {
        submit: family ? "Save" : "Add family",
        cancel: close,
        onsubmit: async ({ name }) => {
          if (family) await api("PUT", `families/${family.id}`, { name });
          else await api("POST", "families", { name });
          await refresh();
          toast(family ? "Renamed." : `${name} added, with you in it.`);
        },
      },
      field("Family name", h("input", { name: "name", required: true, maxlength: 60, autocomplete: "off", value: family?.name })),
    ),
  );
}

async function organizerSection() {
  const { families, members } = await api("GET", "organizer");
  const showInvite = (family, code) =>
    linkDialog(`Invite to ${family.name}`, `Send this to people in ${family.name}. Anyone who has it can join.`, `${location.origin}/join#${code}`);
  const button = (label, name, onclick, props) => h("button", { type: "button", "aria-label": `${label}: ${name}`, onclick, ...props }, label);

  const familyRow = (f) =>
    h("li", {}, h("span", {}, f.name),
      button("Invite link", f.name, () => showInvite(f, f.invite), { class: "primary" }),
      button("Replace link", f.name, () => confirmDialog({
        title: `Replace the invite link for ${f.name}?`,
        body: "The old link stops working. People who already joined aren't affected.",
        confirm: "Replace link",
        run: async () => {
          const { invite } = await api("POST", `families/${f.id}/invite`);
          await refresh();
          showInvite(f, invite);
        },
      })),
      button("Rename", f.name, () => familyNameDialog(f)),
      button("Delete", f.name, () => confirmDialog({
        title: `Delete ${f.name}?`,
        body: "Accounts and wishlists stay, but people who only shared this family stop seeing each other.",
        confirm: "Delete family",
        danger: true,
        run: async () => { await api("DELETE", `families/${f.id}`); await refresh(); toast(`${f.name} was deleted.`); },
      })));

  const familyBox = (m, f) =>
    h("label", { class: "check" },
      h("input", { type: "checkbox", checked: m.families.includes(f.id), onchange: (event) => attempt(async () => {
        const joining = event.target.checked;
        await api(joining ? "PUT" : "DELETE", `families/${f.id}/members/${m.id}`);
        toast(joining ? `${m.name} is now in ${f.name}.` : `${m.name} is no longer in ${f.name}.`);
      }) }),
      f.name);

  const personRow = (m) =>
    h("li", { role: "group", "aria-label": m.name }, h("span", {}, m.id === me.id ? `${m.name} (you)` : m.name),
      families.map((f) => familyBox(m, f)),
      m.id !== me.id && [
        button("Reset password", m.name, () => attempt(async () => {
          const { token } = await api("POST", `members/${m.id}/reset`);
          linkDialog(`Reset link for ${m.name}`, `Send this only to ${m.name}. It works once, within 3 days.`, `${location.origin}/reset#${token}`);
        })),
        button("Remove", m.name, () => confirmDialog({
          title: `Remove ${m.name}?`,
          body: `This deletes ${m.name}'s account and wishlist for good. Gifts others reserved for them disappear, and anything they had reserved opens up again.`,
          confirm: "Remove",
          danger: true,
          run: async () => { await api("DELETE", `members/${m.id}`); await refresh(); toast(`${m.name} was removed.`); },
        })),
      ]);

  return h("section", {}, h("h2", {}, "Families"),
    h("p", { class: "quiet" }, "People only see those they share a family with."),
    families.length > 0 && h("ul", { class: "people" }, families.map(familyRow)),
    h("div", { class: "actions" }, h("button", { type: "button", onclick: () => familyNameDialog() }, "Add a family")),
    h("h3", {}, "People"),
    h("ul", { class: "people" }, members.map(personRow)));
}

start();
