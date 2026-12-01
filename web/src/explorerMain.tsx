import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Explorer } from "./Explorer.tsx";
import "./styles.css";
import "./assistant.css";
import "./explorer.css";
import { applyTheme, storedTheme } from "./theme.ts";

applyTheme(storedTheme());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Explorer />
  </StrictMode>,
);
