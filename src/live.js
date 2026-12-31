// Tells open pages when a wishlist changes, so they can load it again. Messages
// carry only whose list changed, and never reach someone who shouldn't know:
// a list's owner isn't told when a reservation on it changes, because even the
// timing would give it away.
const MAX_PER_MEMBER = 12;
const listeners = new Set(); // { response, memberId, findMember }

function drop(listener) {
  listeners.delete(listener);
  listener.response.end();
}

// findMember returns who the connection belongs to, or null once they're logged out.
export function listen(response, memberId, findMember) {
  const mine = [...listeners].filter((l) => l.memberId === memberId);
  if (mine.length >= MAX_PER_MEMBER) drop(mine[0]);
  const listener = { response, memberId, findMember };
  listeners.add(listener);
  response.on("close", () => listeners.delete(listener));
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
  response.write("retry: 3000\n\n");
}

// mayKnow decides who hears about it.
export function announce(ownerId, mayKnow) {
  for (const listener of [...listeners]) {
    const member = listener.findMember();
    if (!member) drop(listener);
    else if (mayKnow(member)) listener.response.write(`data: ${ownerId}\n\n`);
  }
}

// Cloudflare closes connections that stay quiet for too long.
setInterval(() => {
  for (const listener of [...listeners]) {
    if (listener.findMember()) listener.response.write(": still here\n\n");
    else drop(listener);
  }
}, 25_000).unref();

export const closeAll = () => [...listeners].forEach(drop);
