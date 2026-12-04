import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import CallerPage from "./caller";
import TrackPage from "./track";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-sans-devanagari/400.css";
import "@fontsource/ibm-plex-sans-devanagari/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles.css";

// Three screens, one app: the control room (/), the caller's phone (/report) and the family's tracking
// link (/track/<token>).
const path = window.location.pathname;
const track = path.match(/^\/track\/([\w-]+)/);
const page = path.startsWith("/report") ? <CallerPage /> : track ? <TrackPage token={track[1]} /> : <App />;
if (path.startsWith("/report") || track) document.body.classList.add("phone-body");

ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode>{page}</React.StrictMode>);
