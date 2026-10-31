import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

export const metadata = {
  title: "BIKE STORE MDZ",
  description: "Gestion de comprobantes, clientes, productos y cuentas corrientes"
};

export default function RootLayout({ children }) {
  return (
    <html lang="es">
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}

