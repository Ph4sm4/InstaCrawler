# Instagram follower crawler

Give it your profile link. It opens a browser, clicks **Followers**, scrolls to the end,
and saves everyone. Run it again later and it tells you who unfollowed you.

## Setup (once)

You need Node.js 18 or newer from https://nodejs.org. Then, in this folder:

```bash
npm install
```

## Use

```bash
node crawl.js https://www.instagram.com/olaf_dalach/
```

- **First run:** a browser window opens. Log in to Instagram there, because Instagram
  doesn't show follower lists to anyone who isn't logged in. The script then continues by
  itself. The login is remembered in the `browser-profile/` folder, so you won't need to do
  this again.
- **Every run:** watch it scroll the followers list. At the end you get:
  - `followers_olaf_dalach.txt`: today's list, one username per line
  - who **unfollowed** you and who's **new** since the last run (also added to
    `snapshots/changes.log`)

Once you're logged in, you can add `--headless` to run without a visible window, for
example from a daily scheduled job.

## Good to know

- "Unfollowed" also includes accounts that were deleted or deactivated, and people who
  blocked you.
- Instagram sometimes leaves a few accounts out of the list, such as spam or restricted
  accounts. If the script reports a big gap between the count on the profile and the
  number it collected, run it again later.
- Instagram doesn't like automated browsing. A run every day or so is fine. Don't run it
  every few minutes.
- The `browser-profile/` folder contains your logged-in Instagram session. Don't share it.
