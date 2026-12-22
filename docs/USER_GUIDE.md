# User guide

Reco aggregator collects the books, movies and TV shows that YouTube videos recommend, and builds your own library from them. You can then ask questions about the library in a chat, or explore it with SQL.

Live app: **https://reco-aggregator.aman-khandelwal1.workers.dev**

## 1. Sign in

1. Open the app. Cloudflare Access shows a login page.
2. Enter your email address. Access sends a one-time code to that address.
3. Enter the code. You are signed in for 24 hours.

Your email is your account. Each email gets its own private library, and nobody else can see it. The app allows up to 50 users. Changing your email starts a new, empty library.

To sign out, select **Log out** in the header.

## 2. Add a video

1. Open the **Videos** tab.
2. Paste a YouTube link into **YouTube link**. Normal, `youtu.be`, mobile, Shorts and live links all work.
3. Optional: write **Notes** to steer the extraction, for example:
   - "only books suitable for a 10-year-old"
   - "skip the sponsor segment"
   - "only the TV shows, not the movies"
4. Select **Add video**.

The video must be public, and at most 3 hours long. Each user can add 20 videos per day.

### Watch the progress

The video appears under **Run history → Running now**, with a spinner and the current stage:

| Stage | What happens |
|---|---|
| Queued | The run is waiting to start. |
| Reading video info | The title, channel and length come from YouTube. |
| Analyzing video | Gemini watches the video. Long videos show "Part 1 of 3" and so on. |
| Matching titles (4/10) | Each item is matched against TMDB, Open Library or Google Books. |
| Saving | The results are stored in your library. |

You can close the tab. The run continues on the server, and every open tab shows the same progress.

When the run ends, the video moves to **Earlier**, with a colored status:

| Status | Meaning |
|---|---|
| **Done: 8 items** (green) | The video recommends things, and 8 were found. |
| **Not a recommendation video** (grey) | Gemini found no book, movie or TV recommendations. Open the video to see its reason. |
| **Failed** (red) | Something went wrong. Open the video to see why, then select **Retry**. |

Each row also shows when you added the video, for example "Added Today, 6:41 PM".

## 3. Read the results

Select a video in the list to open it. For each item you see:

- the poster or cover, the title, the year and the creator,
- a link to its TMDB, Open Library or Google Books page,
- the time in the video where it is mentioned, linked to that moment on YouTube,
- a short quote from the video,
- "not recommended" if the speaker advised against it.

### Fix a wrong match

Sometimes the catalog match is wrong, or no match is found ("unmatched").

1. Select **Wrong match?** (or **Find match** for an unmatched item).
2. Choose the type, edit the title if needed, and select **Search**.
3. Pick the right entry. Or select **None of these: remove the match** to keep the item without a catalog link.

The fix is remembered. If another video mentions the same title, the app uses your choice.

### Notes and re-analyze

In the open video you can change its **Notes** and select **Save notes**. To run the analysis again with the new notes, select **Re-analyze**. A re-run counts toward the daily limit.

## 4. Chat with your library

The chat panel is on the right side of the page (below the list on a narrow screen). Ask in plain language, for example:

- "Which books in my library are about grief?"
- "What genres do I collect most?"
- "Which items did more than one channel recommend?"
- "Mark The Goldfinch as want-to-read."
- "Suggest shows similar to Severance that I don't have."
- "Add this video: https://www.youtube.com/watch?v=…"

The assistant searches your library with tools. You can see each step under its answer, for example "search: grief". Answers name the video and link to the moment where an item was recommended.

| Control | What it does |
|---|---|
| **Send** (or Enter) | Sends the message. Shift+Enter adds a new line. |
| **Stop** | Stops the current answer. |
| **Try again** | Retries an answer that failed. |
| **New chat** | Clears the conversation and starts fresh. Your library is not changed. |

One answer runs at a time. Each user can send 60 chat messages per day. The chat history is kept on the server, so it is still there after a reload or on another device.

## 5. Explore your data (Data tab)

Open the **Data** tab to see the tables behind your library.

### Browse a table

The left side lists four tables, with their row counts:

| Table | One row per |
|---|---|
| `videos` | video you added: link, notes, title, channel, status |
| `items` | book, movie or show: title, year, creators, genres, your status and rating |
| `mentions` | item in a video: the timestamp, the quote and the sentiment |
| `lookups` | cached catalog match, including your manual fixes |

Select a table to see its columns and its rows, 100 at a time, newest first. Use **Previous** and **Next** to page through.

### Run SQL

1. Select **SQL editor**, **Query this table**, or one of the **Examples**.
2. Write a query, then select **Run** or press Ctrl+Enter (⌘+Enter on a Mac).
3. The results appear below, with the number of rows and the time the query took.

Example: items that two or more videos recommend.

```sql
SELECT i.title, i.type,
       COUNT(DISTINCT m.video_id) AS videos,
       GROUP_CONCAT(DISTINCT v.channel) AS channels
FROM items i
JOIN mentions m ON m.item_id = i.id
JOIN videos v ON v.id = m.video_id
GROUP BY i.id
HAVING videos >= 2
ORDER BY videos DESC;
```

Rules:

- **Read-only:** one `SELECT`, `WITH`, `EXPLAIN` or `VALUES` statement at a time. A query cannot change your data.
- At most 1,000 rows are shown. Add `LIMIT` or a `WHERE` filter to narrow a large result.
- Long text in a cell is shortened to 500 characters.
- If the query has an error, SQLite's message is shown, for example "no such column: titel".

Select **Export CSV** to download the rows you see. Your last 20 queries are listed under **History** in this browser.

## 6. Clear all data

To start over, select **Clear all data** in the header. Type `DELETE` to confirm, then select **Delete everything**.

This deletes all your videos, books, movies and shows, your ratings, notes and match fixes, and the chat. It cannot be undone. Your daily limits do not reset. You cannot clear your data while a video is still being analyzed.

## 7. Limits

| Limit | Value |
|---|---|
| Users | 50 |
| Videos per day | 20 per user |
| Chat messages per day | 60 per user |
| Video length | 3 hours |
| Notes | 2,000 characters |
| Chat message | 4,000 characters |
| SQL query | 10,000 characters, 1,000 result rows |

## 8. Troubleshooting

| Problem | What to do |
|---|---|
| No login code arrives | Check your spam folder, then request a new code. |
| "That is not a YouTube video link." | Use a link to one video, not a playlist or channel. |
| A video failed | Open it to see the reason. Private and unlisted videos cannot be analyzed. Select **Retry** for a temporary error. |
| "You reached today's limit…" | The daily limits reset after 24 hours. |
| An item has the wrong poster or title | Use **Wrong match?** (section 3). |
| The chat says "The model request failed." | Select **Try again**. If it keeps failing, the model provider may be busy. |
| "Your session ended. Reload the page to sign in." | Reload the page and sign in with a new code. |
