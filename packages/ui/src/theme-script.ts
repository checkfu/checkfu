export const STORAGE_KEY = "theme"

// The page's first script, which the worker's policy allows by its hash: the theme, whether this is the
// sign-in page, and the question of whether the session is good, asked now so the answer is on its way
// while the app loads (the app reads `window.checkfuSession` once, for its first check).
export const THEME_SCRIPT = `try{var t=localStorage.getItem("${STORAGE_KEY}")==="dark"?"dark":"light";document.documentElement.classList.add(t);if(location.pathname==="/sign-in")document.documentElement.classList.add("signing-in");else window.checkfuSession=fetch("/auth/session")}catch(e){}`
