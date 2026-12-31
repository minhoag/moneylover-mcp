import base64, getpass, json, os, sys, urllib.request, urllib.error, re
from pathlib import Path
from datetime import datetime, timezone

def post(url, data, headers):
    req=urllib.request.Request(url,data=json.dumps(data).encode(),method='POST',headers={'User-Agent':'MoneyLover-Personal-Finance-MCP/1.0','Accept':'application/json','Content-Type':'application/json',**headers})
    try:
        with urllib.request.urlopen(req,timeout=30) as r:
            body=json.loads(r.read()); print('HTTP',r.status,'stage:',url.split('/')[-1],flush=True);return body
    except urllib.error.HTTPError as e:
        b=e.read(10000).decode('utf-8','replace').lower(); print('HTTP',e.code,'stage:',url.split('/')[-1],'Cloudflare 1010:',('1010' in b or 'browser_signature_banned' in b),'Cloudflare:',('cloudflare' in b),flush=True);sys.exit(1)
    except Exception as e: print(type(e).__name__, 'stage:',url.split('/')[-1],flush=True);sys.exit(2)

def data_in(d):
    return d.get('data') if isinstance(d.get('data'),dict) else d

client=getpass.getpass('OAuth client ID: ')
secret=getpass.getpass('OAuth client secret: ')
headers={'client':client,'apiversion':'4','dataformat':'json','platform':'1','appversion':'7150'}
first=post('https://oauth.moneylover.me/request-token',{}, {**headers,'Authorization':'Basic '+base64.b64encode((client+':'+secret).encode()).decode()})
request_token=data_in(first).get('request_token')
if not request_token: print('OAuth did not grant request token');sys.exit(3)
email=getpass.getpass('Money Lover email: ')
password=getpass.getpass('Money Lover password: ')
second=post('https://oauth.moneylover.me/token',{'email':email,'password':password},{**headers,'Authorization':'Bearer '+request_token})
del password, request_token
payload=data_in(second)
access=payload.get('access_token'); refresh=payload.get('refresh_token')
if not access: print('OAuth did not grant access token; response keys:',list(payload.keys()));sys.exit(4)
print('Access token received; refresh token available:',bool(refresh),flush=True)
account=post('https://revoapi.moneylover.me/api/sync/pull/account',{}, {**headers,'Authorization':'Bearer '+access})
if account.get('error') or account.get('e') or account.get('status') is False:
    msg=str(account.get('message') or '')
    msg=re.sub(r'[A-Za-z0-9_-]{20,}', '[redacted]', msg)[:150]
    err=account.get('error', account.get('e'))
    print('Account read rejected; error:',err if type(err) in (int,bool) else '[redacted]','message:',msg,flush=True)
    sys.exit(5)
print('Account read response keys:',list(account.keys()),flush=True)
print('Account list verified.',flush=True)
# Store credential and tokens only if authenticated read succeeded; no password.
private=Path(os.environ.get('MONEYLOVER_PRIVATE_DIR') or (Path(__file__).resolve().parent.parent / '.moneylover-private')); private.mkdir(mode=0o700,exist_ok=True); private.chmod(0o700)
cache=private/'.moneylover-mcp'; cache.mkdir(mode=0o700,exist_ok=True); cache.chmod(0o700)
name=base64.urlsafe_b64encode(email.encode()).rstrip(b'=').decode()+'.revo.json'
for path,obj in [(cache/name,{'token':access,'refreshToken':refresh,'updatedAt':datetime.now(timezone.utc).isoformat()}),(private/'oauth.json',{'email':email,'client':client,'secret':secret})]:
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as f: json.dump(obj,f)
    os.chmod(path,0o600)
print('Private token cache written (no password).',flush=True)
