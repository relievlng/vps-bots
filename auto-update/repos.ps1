# Repos this server keeps in sync with GitHub. update.ps1 checks each one every minute.
# Edit this file to add or change repos; no need to touch the scheduled task.
#
#   Name        - label used in update.log
#   Path        - the folder on this server
#   Branch      - branch to follow (default: main)
#   Url         - optional: clone from here into Path if it isn't there yet
#   AfterUpdate - optional: runs inside Path after new commits land; gets the list of
#                 changed files (paths relative to the repo) as its first argument

@(
    @{
        Name   = "Bot"
        Path   = "C:\Users\wink\Documents\Bot\Bot"
        Branch = "main"
        AfterUpdate = {
            param($ChangedFiles)
            if ($ChangedFiles -contains "requirements.txt") {
                & C:\Python312\python.exe -m pip install --disable-pip-version-check -r requirements.txt
            }
            # Restart the bot + website, but only if they're meant to be running:
            # stop.ps1 deletes logs\bot.pid, so a bot you stopped on purpose stays stopped.
            if (Test-Path "logs\bot.pid") { & .\start.ps1 }
        }
    }

    # FiveM: each repo folder is a [category] under resources, so FiveM looks inside it.
    # New code goes live at the next server restart (txAdmin) - nothing restarts here.
    @{
        Name   = "aether-scripts"
        Path   = "C:\txData\aether\resources\[aether-scripts]"
        Branch = "main"
        Url    = "https://github.com/mimi-devs/aether-scripts.git"
    }

    # Still to add once they're cloned + pushed (same pattern, folder named [aether-weapons] / [aether-mlos]):
    #   mimi-devs/aether-weapons, mimi-devs/aether-mlos
)
