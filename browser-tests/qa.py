import asyncio,functools,http.server,threading
from playwright.async_api import async_playwright
import os
HERE=os.path.dirname(os.path.abspath(__file__));ROOT=os.path.dirname(HERE)
H=functools.partial(http.server.SimpleHTTPRequestHandler,directory=ROOT)
H.func.log_message=lambda *a:None
srv=http.server.ThreadingHTTPServer(('127.0.0.1',8765),H);threading.Thread(target=srv.serve_forever,daemon=True).start()
U='http://127.0.0.1:8765/';res=[]
def ok(n,c):res.append(c);print('PASS' if c else 'FAIL',n)
async def main():
 async with async_playwright() as p:
  b=await p.chromium.launch()
  async def page(sdk=True):
   c=await b.new_context(viewport={'width':360,'height':740});g=await c.new_page();g.set_default_timeout(4000);g.errs=[]
   g.on('pageerror',lambda e:g.errs.append(str(e)))
   async def r(route):
    if sdk: await route.fulfill(path=HERE+'/fake.js',content_type='application/javascript')
    else: await route.abort()
   await g.route('**/cdnjs*/**',r);await g.route('**/cdn.jsdelivr*/**',r);return g
  async def wide(n):ok('no sideways scroll: '+n,await g.evaluate('document.documentElement.scrollWidth<=innerWidth'))
  async def log():return await g.inner_text('#log')
  async def click(t):await g.locator('button:visible',has_text=t).first.click();await g.wait_for_timeout(250)
  try:
   g=await page();await g.goto(U)
   for v in ['new','orders','wallet','home']:
    await g.click(f'nav [data-go={v}]');ok('nav '+v,await g.is_visible(f'[data-view={v}]'));await wide(v)
   for t,x in [('Lock','locked'),('Release','seller'),('Refund','buyer')]:
    await g.click(f'[data-demo]:has-text("{t}")');ok('animation '+t,x in await g.inner_text('#demoText'))
   await g.click('nav [data-go=orders]');ok('empty orders state','No orders' in await g.inner_text('#list'))
   await g.click('nav [data-go=wallet]');await click('Get my code');ok('wallet code',(await g.input_value('#code')).startswith('G'))
   await g.fill('#joinLink','junk');await click('Open order');ok('bad link rejected','not a HoldAm' in await log())
   await g.click('nav [data-go=new]');await g.fill('#naira','700');await click('Lock the money');ok('bad price rejected','steps of' in await log())
   await g.fill('#naira','25000');await g.fill('#seller','abc');await click('Lock the money');ok('one code only rejected','both codes' in await log())
   await g.fill('#seller','');await g.evaluate('window.OFFLINE=1');await click('Lock the money');ok('network failure reported','fetch failed' in await log())
   await g.evaluate('window.OFFLINE=0');await g.click('nav [data-go=orders]');ok('failed lock leaves no order','No orders' in await g.inner_text('#list'))
   await g.click('nav [data-go=new]');await click('Lock the money');await g.wait_for_timeout(500)
   ok('lock opens order',await g.is_visible('#order'));ok('paid banner',await g.is_visible('#paid'));await wide('order')
   await click('Test: try to move');ok('solo blocked','Blocked' in await log())
   await click('Deadline passed');ok('early refund blocked','Not yet' in await log())
   await click('Check the lock');ok('check lock','Checked on Stellar' in await log())
   await g.fill('#why','<img src=x onerror=alert(1)>');await g.evaluate('navigator.share=async()=>{}');await click('Sign and send');ok('dispute signed, input not run as HTML','<img' in await g.inner_text('#case') and await g.locator('#case img').count()==0)
   await click('Approve payment release');ok('1 of 2 shown','1/2' in await g.text_content('#count'))
   await g.click('#tabs button:has-text("Seller")');await click('Approve payment release');await g.wait_for_timeout(400)
   ok('signers read from ledger','Buyer and Seller keys' in await g.inner_text('#need'));ok('release completes','Seller paid' in await g.inner_text('#result'));ok('3 receipts? lock and release listed',await g.locator('#timeline a').count()>=2)
   await g.reload();await g.wait_for_timeout(600);await g.click('nav [data-go=orders]');ok('history shows paid','Seller paid' in await g.inner_text('#list'))
   u=await g.locator('#list button').first.click() or g.url;await g.wait_for_timeout(500);ok('closed order reopens',await g.is_visible('#result'))
   ok('no page errors (app)',not g.errs);print(g.errs)
   g=await page();await g.goto(U+'demo.html')
   for i in range(8):await g.click('#next');await g.wait_for_timeout(250)
   ok('demo 8 steps',await g.inner_text('#where')=='Demo complete');await wide('demo');ok('no page errors (demo)',not g.errs);print(g.errs,await g.inner_text('#error'))
   # separate devices, altered link, deadline refund, refund path
   S=await page();await S.goto(U);await S.click('nav [data-go=wallet]');await S.click('#getCode');await S.wait_for_timeout(300);sc=await S.input_value('#code')
   R=await S.context.new_page()
   g=await page();await g.goto(U)
   ledger=await S.evaluate("localStorage.getItem('L')");await g.evaluate('l=>localStorage.setItem("L",l)',ledger)
   await g.click('nav [data-go=new]');await g.fill('#seller',sc);await g.fill('#referee','GREFEREE1');await click('Lock the money');await g.wait_for_timeout(500)
   await g.evaluate('()=>{navigator.share=async d=>{window.sent=d.url}}');await click('Approve payment release');await click('Send my approval');link=await g.evaluate('window.sent')
   await S.evaluate('l=>localStorage.setItem("L",l)',await g.evaluate("localStorage.getItem('L')"))
   old,g=g,S;await g.goto(link);await g.wait_for_timeout(600);await click('Approve payment release');await g.wait_for_timeout(400);ok('two devices release by link','Seller paid' in await g.inner_text('#result'))
   g=old;await g.goto(U+'#'+link.split('#')[1].replace('k=Release','k=Refund'));await g.reload();await g.wait_for_timeout(500);t=await log();ok('altered link refused','altered' in t or 'cannot be verified' in t or 'does not match' in t)
   g=await page();await g.goto(U);await g.click('nav [data-go=new]');await g.evaluate("document.querySelector('#wait').options[0].value=1");await click('Lock the money');await g.wait_for_timeout(1800)
   await click('Deadline passed');await g.wait_for_timeout(400);ok('timeout shows no signers','no signatures' in await g.inner_text('#need'));ok('deadline refund','Buyer refunded' in await g.inner_text('#result'))
   g=await page();await g.goto(U+'demo.html')
   for i in range(8):
    if i==6: await g.select_option('#outcome','Refund')
    await g.click('#next');await g.wait_for_timeout(250)
   ok('demo refund path','refunded' in await g.inner_text('#state'))
   g=await page(False);await g.goto(U);await g.wait_for_timeout(300)
   ok('library blocked: one screen, clear message',await g.locator('[data-view]:visible').count()==1 and 'Could not load' in await log())
  except Exception as e:ok('script stopped: '+str(e)[:300],False)
  print(sum(res),'of',len(res))
  await b.close()
asyncio.run(main())
