param(
    [string]$BackendUrl = "http://localhost:5001"
)

$ErrorActionPreference = "Stop"
$endpoint = "$($BackendUrl.TrimEnd('/'))/api/ai/tutor"

function Invoke-TutorRequest {
    param(
        [string]$Message,
        [object[]]$History,
        [string]$Jwt
    )

    $body = @{
        message = $Message
        history = $History
    } | ConvertTo-Json -Depth 20

    try {
        $webSession = New-Object Microsoft.PowerShell.Commands.WebRequestSession
        $requestUri = [Uri]$endpoint
        $jwtCookie = New-Object System.Net.Cookie("jwt", $Jwt, "/")
        $webSession.Cookies.Add($requestUri, $jwtCookie)

        $httpResponse = Invoke-WebRequest `
            -Method Post `
            -Uri $requestUri `
            -WebSession $webSession `
            -ContentType "application/json" `
            -Body $body `
            -UseBasicParsing
        return [pscustomobject]@{
            StatusCode = [int]$httpResponse.StatusCode
            Body = $httpResponse.Content | ConvertFrom-Json
        }
    }
    catch {
        $statusCode = $null
        $errorBody = $_.ErrorDetails.Message
        $response = $_.Exception.Response

        if ($null -ne $response) {
            try {
                $statusCode = [int]$response.StatusCode
            }
            catch {
                $statusCode = $null
            }

            if ($response.PSObject.Methods.Name -contains "GetResponseStream") {
                $stream = $response.GetResponseStream()
                if ($null -ne $stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $errorBody = $reader.ReadToEnd()
                    $reader.Dispose()
                }
            }
            elseif (
                $null -ne $response.Content -and
                $response.Content.PSObject.Methods.Name -contains "ReadAsStringAsync"
            ) {
                $errorBody = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            }
        }

        if ([string]::IsNullOrWhiteSpace($errorBody)) {
            $errorBody = $_.Exception.Message
        }
        if (-not [string]::IsNullOrEmpty($Jwt)) {
            $errorBody = $errorBody.Replace($Jwt, "[REDACTED]")
        }

        $statusText = if ($null -ne $statusCode) { " (HTTP $statusCode)" } else { "" }
        throw "Tutor request failed$statusText`: $errorBody"
    }
}

function Show-TutorResponse {
    param(
        [string]$Scenario,
        [object]$Response
    )

    Write-Host "`n=== $Scenario ==="
    Write-Host "HTTP status: $($Response.StatusCode)"
    $body = $Response.Body
    Write-Host "Text:"
    Write-Host $body.text
    Write-Host "stopReason: $($body.stopReason)"
    Write-Host "modelCalls: $($body.modelCalls)"
    Write-Host "usage:"
    Write-Host ($body.usage | ConvertTo-Json -Depth 10)
    Write-Host "trace:"
    Write-Host ($body.trace | ConvertTo-Json -Depth 10)
}

$secureJwt = Read-Host -Prompt "Enter your JWT cookie value" -AsSecureString
if ($null -eq $secureJwt -or $secureJwt.Length -eq 0) {
    throw "A JWT cookie value is required."
}

$jwtPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureJwt)
try {
    $jwt = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($jwtPointer)
    $jwt = ($jwt -replace '[\r\n]', '').Trim()
    if ([string]::IsNullOrWhiteSpace($jwt)) {
        throw "The JWT cookie value is empty after removing whitespace."
    }
    if ($jwt -notmatch '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$') {
        throw "The JWT cookie value contains unexpected characters or is not a compact signed JWT. Enter only the token value."
    }

    $normalResponse = Invoke-TutorRequest `
        -Message "Explain the difference between 'make' and 'do' with a short example." `
        -History @() `
        -Jwt $jwt
    Show-TutorResponse -Scenario "Normal tutor response" -Response $normalResponse

    $toolResponse = Invoke-TutorRequest `
        -Message "Use lookup_examples to find example sentences for 'on the other hand', then explain how the phrase is used." `
        -History @() `
        -Jwt $jwt
    Show-TutorResponse -Scenario "Tool-assisted response (lookup_examples)" -Response $toolResponse

    $lookupUsed = @(
        $toolResponse.Body.trace | Where-Object {
            $_.type -eq "tool" -and $_.toolName -eq "lookup_examples"
        }
    ).Count -gt 0
    if (-not $lookupUsed) {
        Write-Warning "The response trace does not show a lookup_examples call; the model may not have selected the tool."
    }

    if ($null -eq $toolResponse.Body.history) {
        throw "The tutor response did not include history, so the multi-turn scenario cannot continue."
    }

    $multiTurnResponse = Invoke-TutorRequest `
        -Message "Can you give me one more example using that phrase?" `
        -History @($toolResponse.Body.history) `
        -Jwt $jwt
    Show-TutorResponse -Scenario "Multi-turn follow-up" -Response $multiTurnResponse
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($jwtPointer)
    $jwt = $null
    $secureJwt.Dispose()
}
