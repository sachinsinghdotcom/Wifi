#!/data/data/com.termux/files/usr/bin/bash
# ╔══════════════════════════════════════════════╗
# ║     ENDERPERL — Termux Setup & Launcher      ║
# ╚══════════════════════════════════════════════╝

CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
RED='\033[0;31m'
BOLD='\033[1m'
DIM='\033[2m'
RESET='\033[0m'

clear
echo ""
echo -e "${BOLD}${CYAN}  ╔══════════════════════════════════════╗${RESET}"
echo -e "${BOLD}${CYAN}  ║      ENDERPERL  Termux Launcher      ║${RESET}"
echo -e "${BOLD}${CYAN}  ╚══════════════════════════════════════╝${RESET}"
echo ""

# ── STEP 1: Check Termux storage ──────────────────────
echo -e "  ${DIM}[1/4]${RESET} Checking environment..."

if [ ! -d "$HOME" ]; then
  echo -e "  ${RED}✗ Not running in Termux${RESET}"
  exit 1
fi
echo -e "  ${GREEN}✓${RESET} Termux detected"

# ── STEP 2: Install packages if needed ────────────────
echo ""
echo -e "  ${DIM}[2/4]${RESET} Checking dependencies..."

if ! command -v node &> /dev/null; then
  echo -e "  ${YELLOW}⟳ Node.js not found — installing...${RESET}"
  pkg update -y -q
  pkg install nodejs -y -q
  echo -e "  ${GREEN}✓${RESET} Node.js installed: $(node -v)"
else
  echo -e "  ${GREEN}✓${RESET} Node.js: $(node -v)"
fi

if ! command -v npm &> /dev/null; then
  echo -e "  ${RED}✗ npm not found — try: pkg install nodejs${RESET}"
  exit 1
fi
echo -e "  ${GREEN}✓${RESET} npm: $(npm -v)"

# ── STEP 3: Find or create project folder ─────────────
echo ""
echo -e "  ${DIM}[3/4]${RESET} Setting up project..."

# Default to ~/ptt-app or ~/enderperl
PROJ=""
if [ -d "$HOME/storage/downloads/ptt-app" ]; then
  PROJ="$HOME/storage/downloads/ptt-app"
elif [ -d "$HOME/ptt-app" ]; then
  PROJ="$HOME/ptt-app"
elif [ -d "$HOME/enderperl" ]; then
  PROJ="$HOME/enderperl"
else
  PROJ="$HOME/enderperl"
  mkdir -p "$PROJ/public"
  echo -e "  ${YELLOW}⟳ Created: $PROJ${RESET}"
fi

echo -e "  ${GREEN}✓${RESET} Project folder: ${CYAN}$PROJ${RESET}"
cd "$PROJ"

# Ensure public folder
mkdir -p public

# Check files
if [ ! -f "server.js" ]; then
  echo -e "  ${RED}✗ server.js not found in $PROJ${RESET}"
  echo -e "  ${DIM}  Copy server.js and public/index.html here first${RESET}"
  exit 1
fi

if [ ! -f "public/index.html" ]; then
  echo -e "  ${YELLOW}⚠ public/index.html not found — copying if enderperl.html exists${RESET}"
  if [ -f "public/enderperl.html" ]; then
    cp public/enderperl.html public/index.html
    echo -e "  ${GREEN}✓${RESET} Copied enderperl.html → index.html"
  fi
fi

# Install npm packages
if [ ! -d "node_modules" ] || [ ! -d "node_modules/express" ]; then
  echo -e "  ${YELLOW}⟳ Installing npm packages (express, ws)...${RESET}"
  npm install --silent
  echo -e "  ${GREEN}✓${RESET} npm packages installed"
else
  echo -e "  ${GREEN}✓${RESET} npm packages already installed"
fi

# ── STEP 4: Get WiFi IP ────────────────────────────────
echo ""
echo -e "  ${DIM}[4/4]${RESET} Detecting WiFi IP..."

WIFI_IP=$(ip route get 1.1.1.1 2>/dev/null | grep -oP 'src \K\S+' | head -1)
if [ -z "$WIFI_IP" ]; then
  WIFI_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
fi
if [ -z "$WIFI_IP" ]; then
  WIFI_IP="localhost"
fi

echo -e "  ${GREEN}✓${RESET} WiFi IP: ${CYAN}$WIFI_IP${RESET}"

# ── LAUNCH ────────────────────────────────────────────
echo ""
echo -e "  ${GREEN}●${RESET} ${BOLD}${GREEN}Starting Enderperl...${RESET}"
echo ""
echo -e "  ${YELLOW}◈${RESET} Open on THIS phone : ${CYAN}http://localhost:3000${RESET}"
echo -e "  ${YELLOW}◈${RESET} Open on other devices : ${CYAN}http://$WIFI_IP:3000${RESET}"
echo ""
echo -e "  ${DIM}  Make sure all devices are on the same WiFi${RESET}"
echo -e "  ${DIM}  Press Ctrl+C to stop the server${RESET}"
echo ""
echo -e "  ${DIM}──────────────── Activity log ─────────────────${RESET}"
echo ""

node server.js
