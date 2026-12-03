export const STORAGE_KEY = "theme"

export const THEME_SCRIPT = `try{var t=localStorage.getItem("${STORAGE_KEY}")==="dark"?"dark":"light";document.documentElement.classList.add(t)}catch(e){}`
