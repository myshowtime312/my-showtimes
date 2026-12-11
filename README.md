# My Showtimes

A personal app that shows which films on your Letterboxd watchlist and likes are playing near you,
with posters, and which of your watchlist films are streaming on HBO Max, Criterion Channel or Kanopy.

For personal, non-commercial use. Showtimes come from SceneF; posters and streaming info come from TMDB
(which gets its streaming data from JustWatch).

## Set up (about 15 minutes)

1. Make a free account at github.com.
2. Create a new repository named `my-showtimes` (Public, add nothing else).
3. Upload everything in this folder to it: click "uploading an existing file", drag the contents in, and commit.
   Make sure the hidden `.github` folder came along. If it did not, click Add file > Create new file, type
   `.github/workflows/update.yml` as the name, paste the contents of that file from this folder, and commit.
4. Turn on the website: Settings > Pages > Source "Deploy from a branch" > Branch `main`, folder `/ (root)` > Save.
5. Load the showtimes: Actions tab > "Update showtimes" > Run workflow. Wait for the green check (a few minutes).
   (If GitHub asks, click "I understand my workflows, go ahead and enable them".)
6. Your app's address is `https://YOUR-USERNAME.github.io/my-showtimes/`. Open it on your phone.
   - iPhone: Safari > Share > Add to Home Screen.
   - Android: Chrome > menu > Install app / Add to Home screen.
7. In the app, tap the gear:
   - Lists: upload `watchlist.csv`, and `likes/films.csv`, from your Letterboxd export.
   - Posters & streaming: paste your TMDB key and tap Save and test.
8. The showtimes refresh by themselves every 6 hours. The app reloads them when you open it.

## Adding a city

Edit `config.json` on GitHub (pencil icon). Each place needs a label, a time zone, and either a `zip` or a list of
SceneF `boards`. SceneF covers parts of California, Florida, Hawaii and New York only. Run the Update action once
after saving. Then choose the city under Settings > Places.

## If something is wrong

- "No showtimes file yet": the Update action has not run, or it failed. Open the Actions tab and read the log.
- A city is missing its screenings: the log lists which theaters or days failed.
