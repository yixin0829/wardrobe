import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { configureStandaloneLayout } from "./standalone-layout.js";
import "./styles.css";

configureStandaloneLayout(window);

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js"));
}
