/**
 * 4942 domains of two parts under which anybody can have a name, such as co.uk, from the list of public suffixes. The parts before the
 * dot stand behind the one after it. Made by scripts/generate-domain-suffixes.ts.
 */
export const domainSuffixes: string = `
ac: com edu gov mil net org
academy: official
ad: nom
ae: ac blogspot co gov mil net nom org sch
aero: accident-investigation accident-prevention aerobatic aeroclub aerodrome agents air-surveillance air-traffic-control aircraft airline
 airport airtraffic ambulance amusement association author ballooning broker caa cargo catering certification championship charter
 civilaviation club conference consultant consulting control council crew design dgca educator emergency engine engineer entertainment
 equipment exchange express federation flight freight fuel gliding government groundhandling group hanggliding homebuilt insurance journal
 journalist leasing logistics magazine maintenance media microlight modelling navigation parachuting paragliding passenger-association pilot
 press production recreation repbody res research rotorcraft safety scientist services show skydiving software student trader trading
 trainer union workinggroup works
af: com edu gov net nom org
ag: co com net nom org
ai: com net nom off org uwu
al: blogspot com edu gov mil net nom org
am: blogspot co com commune net org
ao: co ed gv it og pb
app: hasura loginline run telebit web wnext
ar: com edu gob gov int mil musica net org tur
arpa: e164 in-addr ip6 iris uri urn
as: gov
asia: cloudns
at: 12hp 2ix 4lima ac biz co futurehosting futuremailing gv info lima-city or priv
au: act asn com conf edu gov id info net nsw nt org oz qld sa tas vic wa
aw: com
az: biz com edu gov info int mil name net org pp pro
ba: blogspot com edu gov mil net org
bb: biz co com edu gov info net org store tv
bd: *
be: ac blogspot webhosting
bf: gov
bg: 0 1 2 3 4 5 6 7 8 9 a b barsy blogspot c d e f g h i j k l m n o p q r s t u v w x y z
bh: com edu gov net org
bi: co com edu or org
biz: bpl cloudns dscloud dyndns for-better for-more for-some for-the mmafan myftp no-ip orx selfip webhop
bj: asso barreau blogspot gouv
bm: com edu gov net org
bn: co com edu gov net org
bo: academia agro arte blog bolivia ciencia com cooperativa democracia deporte ecologia economia edu empresa gob indigena industria info int
 medicina mil movimiento musica natural net nombre noticias org patria plurinacional politica profesional pueblo revista salud tecnologia
 tksat transporte tv web wiki
br: 9guacu abc adm adv agr aju am anani aparecida arq art ato b barueri belem bhz bio blog bmd boavista bsb campinagrande campinas caxias
 cim cng cnt com contagem coop cri cuiaba curitiba def ecn eco edu emp eng esp etc eti far feira flog floripa fm fnd fortal fot foz fst g12
 ggf goiania gov gru imb ind inf jab jampa jdf joinville jor jus leg lel londrina macapa maceio manaus maringa mat med mil morena mp mus
 natal net niteroi not ntr odo ong org osasco palmas poa ppg pro psc psi pvh qsl radio rec recife ribeirao rio riobranco riopreto salvador
 sampa santamaria santoandre saobernardo saogonca sjc slg slz sorocaba srv taxi tc teo the tmp trd tur tv udi vet vix vlog wiki zlg
bs: com edu gov net org we
bt: com edu gov net org
business: co
bw: co org
by: com gov mil nym of
bz: com edu gov net nym org za
ca: ab barsy bc blogspot co gc mb nb nf nl no-ip ns nt nu on pe qc sk yk
cc: cloudns fantasyleague ftpaccess game-server myphotos scrapping twmail
cd: gov
cf: blogspot
ch: 12hp 2ix 4lima blogspot dnsking gotdns lima-city linkyard-cloud square7
ci: ac asso aéroport co com ed edu fin go gouv int md net or org presse
city: ng
ck: !www *
cl: blogspot co gob gov mil nom
cloud: linkyard trafficplex vapor voorloper
club: barsy cloudns pony
cm: co com gov net
cn: ac ah bj com cq edu fj gd gov gs gx gz ha hb he hi hk hl hn instantcloud jl js jx ln mil mo net nm nx org qh sc sd sh sn sx tj tw xj xz
 yn zj 公司 網絡 网络
co: arts carrd com crd edu firm go-vip gov info int leadpages lpages mil mypi n4t net nodum nom org rec repl web
com: 001www 1kapp 3utilities 4u africa alpha-myqnapcloud appchizi applinzi appspot ar balena-devices barsycenter barsyonline betainabox
 bitballoon blogdns blogspot blogsyte bloxcms bounty-full bplaced br cechire ciscofreak cloudcontrolapp cloudcontrolled cn co codespot
 damnserver dattolocal dattorelay dattoweb ddnsfree ddnsgeek ddnsking ddnslive de dev-myqnapcloud ditchyourip dnsalias dnsdojo dnsiskinky
 doesntexist dontexist doomdns drayddns dreamhosters dsmynas dyn-o-saur dynalias dyndns-at-home dyndns-at-work dyndns-blog dyndns-free
 dyndns-home dyndns-ip dyndns-mail dyndns-office dyndns-pics dyndns-remote dyndns-server dyndns-web dyndns-wiki dyndns-work dynns
 elasticbeanstalk est-a-la-maison est-a-la-masion est-le-patron est-mon-blogueur eu familyds fastly-terrarium fastvps-server firebaseapp
 firewall-gateway flynnhub freebox-os freeboxos from-ak from-al from-ar from-ca from-ct from-dc from-de from-fl from-ga from-hi from-ia
 from-id from-il from-in from-ks from-ky from-ma from-md from-mi from-mn from-mo from-ms from-mt from-nc from-nd from-ne from-nh from-nj
 from-nm from-nv from-oh from-ok from-or from-pa from-pr from-ri from-sc from-sd from-tn from-tx from-ut from-va from-vt from-wa from-wi
 from-wv from-wy gb geekgalaxy getmyip giize githubusercontent gleeze googleapis googlecode gotdns gotpantheon gr health-carereform
 herokuapp herokussl hk hobby-site homelinux homesecuritymac homesecuritypc homeunix hu iamallama is-a-anarchist is-a-blogger
 is-a-bookkeeper is-a-bulls-fan is-a-caterer is-a-chef is-a-conservative is-a-cpa is-a-cubicle-slave is-a-democrat is-a-designer is-a-doctor
 is-a-financialadvisor is-a-geek is-a-green is-a-guru is-a-hard-worker is-a-hunter is-a-landscaper is-a-lawyer is-a-liberal is-a-libertarian
 is-a-llama is-a-musician is-a-nascarfan is-a-nurse is-a-painter is-a-personaltrainer is-a-photographer is-a-player is-a-republican
 is-a-rockstar is-a-socialist is-a-student is-a-teacher is-a-techie is-a-therapist is-an-accountant is-an-actor is-an-actress
 is-an-anarchist is-an-artist is-an-engineer is-an-entertainer is-certified is-gone is-into-anime is-into-cars is-into-cartoons
 is-into-games is-leet is-not-certified is-slick is-uberleet is-with-theband isa-geek isa-hockeynut issmarterthanyou jdevcloud jpn kozow kr
 likes-pie likescandy logoip loseyourip lpusercontent meteorapp mex miniserver myactivedirectory myasustor mydatto mydobiss mydrobo myiphost
 myqnapcloud myravendb mysecuritycamera myshopcolumnss mytuleap myvnc neat-url net-freaks netlify nfshost no on-aptible onrender onthewifi
 ooguy operaunite outsystemscloud ownprovider pagefrontapp pagespeedmobilizer pgfog pixolino point2this publishproxy qa2 qc quicksytes
 rackmaze remotewd rhcloud ru sa saves-the-whales scrysec securitytactics selfip sells-for-less sells-for-u servebbs servebeer
 servecounterstrike serveexchange serveftp servegame servehalflife servehttp servehumour serveirc servemp3 servep2p servepics servequake
 servesarcasm simple-url sinaapp space-to-rent stackhero-network stufftoread teaches-yoga temp-dns theworkpc thingdustdata townnews-staging
 uk unusualperson us uy vipsinaapp wafflecell withgoogle withyoutube workisboring wpcomstaging wpdevcloud writesthisblog xenapponazure xnbay
 yolasite za
community: ravendb
cool: de
cr: ac co ed fi go or sa
cu: com edu gov inf net org
cv: blogspot
cw: com edu net org
cx: ath gov info
cy: ac biz com ekloges gov ltd name net org parliament press pro tm
cz: blogspot co e4 realm
de: 12hp 2ix 4lima barsy blogspot bplaced com dd-dns ddnss dnshome dnsupdater dray-dns draydns dyn-berlin dyn-ip24 dyn-vpn dynamisches-dns
 dyndns1 dynvpn firewall-gateway fuettertdasnetz git-repos goip home-webserver in-berlin in-brb in-butter in-dsl in-vpn internet-dns
 isteingeek istmein keymachine l-o-g-i-n lcube-server lebtimnetz leitungsen lima-city logoip mein-iserv mein-vigor my-gateway my-router
 my-vigor my-wan myhome-server spdns square7 svn-repos syno-ds synology-diskstation synology-ds taifun-dns test-iserv traeumtgerade
 virtual-user virtualuser
design: bss
dev: loginline workers
digital: cloudapps
direct: fastpanel
dk: biz blogspot co firm reg store
dm: com edu gov net org
do: art com edu gob gov mil net org sld web
dz: art asso com edu gov net org pol
ec: com edu fin gob gov info k12 med mil net org pro
education: co
ee: aip com edu fie gov lib med org pri riik
eg: com edu eun gov mil name net org sci
er: *
es: com edu gob nom org
et: biz com edu gov info name net org
eu: barsy cloudns diskstation mycd spdns wellbeingzone
events: co
faith: ybo
farm: storj
fashion: of on
fi: aland blogspot dy häkkinen iki
financial: co
fit: ptplus
fj: *
fk: *
football: of
fr: aeroport asso avocat avoues blogspot cci chambagri chirurgiens-dentistes chirurgiens-dentistes-en-france com experts-comptables fbx-os
 fbxos freebox-os freeboxos geometre-expert gouv greta huissier-justice medecin nom notaires on-web pharmacien port prd tm veterinaire
gd: nom
gdn: cnpy
ge: com edu gov mil net nom org pvt
gg: co cya kaas net org
gh: com edu gov mil org
gi: com edu gov ltd mod org
gl: biz co com edu net nom org
gn: ac com edu gov net org
goog: cloud
gp: asso com edu mobi net org
gr: blogspot com edu gov net nym org
group: discourse
gt: com edu gob ind mil net nom org
gu: com edu gov guam info net org web
gy: co com edu gov net nym org
hk: blogspot com edu gov idv inc ltd net org 个人 個人 公司 政府 敎育 教育 箇人 組織 組织 網絡 網络 组織 组织 网絡 网络
hn: com edu gob mil net nom org
host: cloudaccess freesite half pcloud
hosting: opencraft
hr: blogspot com free from iz name
ht: adult art asso com coop edu firm gouv info med net org perso pol pro rel shop
hu: 2000 agrar blogspot bolt casino city co erotica erotika film forum games hotel info ingatlan jogasz konyvelo lakas media news org priv
 reklam sex shop sport suli szex tm tozsde utazas video
id: ac biz co desa go mil my net or ponpes sch web zone
ie: blogspot gov nym
il: ac co gov idf k12 muni net org
im: ac co com net nom org ro tt tv
in: ac barsy blogspot cloudns co edu firm gen gov ind mil net nic org res
info: barrel-of-knowledge barrell-of-knowledge barsy cloudns dvrcam dynamic-dns dyndns for-our forumz groks-the groks-this here-for-more
 ilovecollege knowsitall mayfirst no-ip nsupdate selfip v-info webhop
ink: ng
int: eu
io: 2038 apigee applicationcloud azurecontainer b-data backplaneapp barsy basicserver boxfuse browsersafetymark cleverapps com dedyn
 definima drud dyn53 enonic github gitlab hasura-app hzc loginline mo-siemens ngrok nid nodum pantheonsite protonet readthedocs resindevice
 sandcats scapp shiftedit spacekit telebit utwente vaporcloud virtualserver wedeploy
iq: com edu gov mil net org
ir: ac co gov id net org sch ايران ایران
is: blogspot com cupcake edu gov int net org
it: 16-b 32-b 64-b abr abruzzo ag agrigento al alessandria alto-adige altoadige an ancona andria-barletta-trani andria-trani-barletta
 andriabarlettatrani andriatranibarletta ao aosta aosta-valley aostavalley aoste ap aq aquila ar arezzo ascoli-piceno ascolipiceno asti at
 av avellino ba balsan balsan-sudtirol balsan-suedtirol balsan-südtirol bari barletta-trani-andria barlettatraniandria bas basilicata
 belluno benevento bergamo bg bi biella bl blogspot bn bo bologna bolzano bolzano-altoadige bozen bozen-sudtirol bozen-suedtirol
 bozen-südtirol br brescia brindisi bs bt bulsan bulsan-sudtirol bulsan-suedtirol bulsan-südtirol bz ca cagliari cal calabria caltanissetta
 cam campania campidano-medio campidanomedio campobasso carbonia-iglesias carboniaiglesias carrara-massa carraramassa caserta catania
 catanzaro cb ce cesena-forli cesena-forlì cesenaforli cesenaforlì ch chieti ci cl cn co como cosenza cr cremona crotone cs ct cuneo cz
 dell-ogliastra dellogliastra edu emilia-romagna emiliaromagna emr en enna fc fe fermo ferrara fg fi firenze florence fm foggia forli-cesena
 forlicesena forlì-cesena forlìcesena fr friuli-v-giulia friuli-ve-giulia friuli-vegiulia friuli-venezia-giulia friuli-veneziagiulia
 friuli-vgiulia friuliv-giulia friulive-giulia friulivegiulia friulivenezia-giulia friuliveneziagiulia friulivgiulia frosinone fvg ge genoa
 genova go gorizia gov gr grosseto iglesias-carbonia iglesiascarbonia im imperia is isernia kr la-spezia laquila laspezia latina laz lazio
 lc le lecce lecco li lig liguria livorno lo lodi lom lombardia lombardy lt lu lucania lucca macerata mantova mar marche massa-carrara
 massacarrara matera mb mc me medio-campidano mediocampidano messina mi milan milano mn mo modena mol molise monza monza-brianza
 monza-e-della-brianza monzabrianza monzaebrianza monzaedellabrianza ms mt na naples napoli no novara nu nuoro og ogliastra olbia-tempio
 olbiatempio or oristano ot pa padova padua palermo parma pavia pc pd pe perugia pesaro-urbino pesarourbino pescara pg pi piacenza piedmont
 piemonte pisa pistoia pmn pn po pordenone potenza pr prato pt pu pug puglia pv pz ra ragusa ravenna rc re reggio-calabria reggio-emilia
 reggiocalabria reggioemilia rg ri rieti rimini rm rn ro roma rome rovigo sa salerno sar sardegna sardinia sassari savona si sic sicilia
 sicily siena siracusa so sondrio sp sr ss suedtirol sv syncloud südtirol ta taa taranto te tempio-olbia tempioolbia teramo terni tn to
 torino tos toscana tp tr trani-andria-barletta trani-barletta-andria traniandriabarletta tranibarlettaandria trapani trentin-sud-tirol
 trentin-sudtirol trentin-sued-tirol trentin-suedtirol trentin-süd-tirol trentin-südtirol trentino trentino-a-adige trentino-aadige
 trentino-alto-adige trentino-altoadige trentino-s-tirol trentino-stirol trentino-sud-tirol trentino-sudtirol trentino-sued-tirol
 trentino-suedtirol trentino-süd-tirol trentino-südtirol trentinoa-adige trentinoaadige trentinoalto-adige trentinoaltoadige trentinos-tirol
 trentinostirol trentinosud-tirol trentinosudtirol trentinosued-tirol trentinosuedtirol trentinosüd-tirol trentinosüdtirol trentinsud-tirol
 trentinsudtirol trentinsued-tirol trentinsuedtirol trentinsüd-tirol trentinsüdtirol trento treviso trieste ts turin tuscany tv ud udine umb
 umbria urbino-pesaro urbinopesaro va val-d-aosta val-daosta vald-aosta valdaosta valle-aosta valle-d-aosta valle-daosta valleaosta
 valled-aosta valledaosta vallee-aoste vallee-d-aoste valleeaoste valleedaoste vallée-aoste vallée-d-aoste valléeaoste valléedaoste vao
 varese vb vc vda ve ven veneto venezia venice verbania vercelli verona vi vibo-valentia vibovalentia vicenza viterbo vr vs vt vv
je: co net org
jm: *
jo: com edu gov mil name net org sch
jp: ac ad aichi akita aomori blogspot chiba co ed ehime fukui fukuoka fukushima gifu go gr gunma hiroshima hokkaido hyogo ibaraki ishikawa
 iwate kagawa kagoshima kanagawa kochi kumamoto kyoto lg mie miyagi miyazaki nagano nagasaki nara ne niigata oita okayama okinawa or osaka
 saga saitama shiga shimane shizuoka tochigi tokushima tokyo tottori toyama usercontent wakayama yamagata yamaguchi yamanashi 三重 京都 佐賀 兵庫
 北海道 千葉 和歌山 埼玉 大分 大阪 奈良 宮城 宮崎 富山 山口 山形 山梨 岐阜 岡山 岩手 島根 広島 徳島 愛媛 愛知 新潟 東京 栃木 沖縄 滋賀 熊本 石川 神奈川 福井 福岡 福島 秋田 群馬 茨城 長崎 長野 青森 静岡 香川 高知 鳥取 鹿児島
ke: ac co go info me mobi ne nom or sc
kg: com edu gov mil net org
kh: *
ki: biz com edu gov info net org
km: ass asso com coop edu gouv gov medecin mil nom notaires org pharmaciens prd presse tm veterinaire
kn: edu gov net org
kp: com edu gov org rep tra
kr: ac blogspot busan chungbuk chungnam co daegu daejeon es gangwon go gwangju gyeongbuk gyeonggi gyeongnam hs incheon jeju jeonbuk jeonnam
 kg mil ms ne or pe re sc seoul ulsan
krd: co edu
kw: com edu emb gov ind net org
ky: com edu gov net org
kz: com edu gov mil net nym org
la: bnr c com edu gov info int net nym org per
land: static
lb: com edu gov net org
lc: co com edu gov net nym org oy
li: blogspot caa nom nym
link: cyon mypep
lk: ac assn com edu gov grp hotel int ltd net ngo org sch soc web
london: in of
lr: com edu gov net org
ls: ac biz co edu gov info net org sc
lt: blogspot gov nym
lu: blogspot nym
lv: asn com conf edu gov id mil net org
ly: com edu gov id med net org plc sch
ma: ac co gov net org press
management: router
mc: asso tm
md: blogspot
me: ac barsy brasilia c66 co daplie ddns diskstation dnsfor dscloud edu filegear filegear-au filegear-de filegear-gb filegear-ie filegear-jp
 filegear-sg glitch gov hopto i234 its loginto myds nctu net nohost noip nym org priv ravendb soundcast synology tcp4 webhop wedeploy yombo
men: for
menu: barsy
mg: co com edu gov mil nom org prd tm
mk: blogspot com edu gov inf name net nom org
ml: com edu gouv gov net org presse
mm: *
mn: edu gov nyc nym org
mo: com edu gov net org
mobi: barsy dscloud
mom: and for
mr: blogspot gov
ms: com edu gov lab net org
mt: com edu net org
mu: ac co com gov net or org
museum: academy agriculture air airguard alabama alaska amber ambulance american americana americanantiques americanart amsterdam and
 annefrank anthro anthropology antiques aquarium arboretum archaeological archaeology architecture art artanddesign artcenter artdeco
 arteducation artgallery arts artsandcrafts asmatart assassination assisi association astronomy atlanta austin australia automotive aviation
 axis badajoz baghdad bahn bale baltimore barcelona baseball basel baths bauern beauxarts beeldengeluid bellevue bergbau berkeley berlin
 bern bible bilbao bill birdart birthplace bonn boston botanical botanicalgarden botanicgarden botany brandywinevalley brasil bristol
 british britishcolumbia broadcast brunel brussel brussels bruxelles building burghof bus bushey cadaques california cambridge can canada
 capebreton carrier cartoonart casadelamoneda castle castres celtic center chattanooga cheltenham chesapeakebay chicago children childrens
 childrensgarden chiropractic chocolate christiansburg cincinnati cinema circus civilisation civilization civilwar clinton clock coal
 coastaldefence cody coldwar collection colonialwilliamsburg coloradoplateau columbia columbus communication communications community
 computer computerhistory comunicações contemporary contemporaryart convent copenhagen corporation correios-e-telecomunicações corvette
 costume countryestate county crafts cranbrook creation cultural culturalcenter culture cyber cymru dali dallas database ddr decorativearts
 delaware delmenhorst denmark depot design detroit dinosaur discovery dolls donostia durham eastafrica eastcoast education educational
 egyptian eisenbahn elburg elvendrell embroidery encyclopedic england entomology environment environmentalconservation epilepsy essex estate
 ethnology exeter exhibition family farm farmequipment farmers farmstead field figueres filatelia film fineart finearts finland flanders
 florida force fortmissoula fortworth foundation francaise frankfurt franziskaner freemasonry freiburg fribourg frog fundacio furniture
 gallery garden gateway geelvinck gemological geology georgia giessen glas glass gorge grandrapids graz guernsey halloffame hamburg handson
 harvestcelebration hawaii health heimatunduhren hellas helsinki hembygdsforbund heritage histoire historical historicalsociety
 historichouses historisch historisches history historyofscience horology house humanities illustration imageandsound indian indiana
 indianapolis indianmarket intelligence interactive iraq iron isleofman jamison jefferson jerusalem jewelry jewish jewishart jfk journalism
 judaica judygarland juedisches juif karate karikatur kids koebenhavn koeln kunst kunstsammlung kunstunddesign labor labour lajolla
 lancashire landes lans larsson lewismiller lincoln linz living livinghistory localhistory london losangeles louvre loyalist lucerne
 luxembourg luzern läns mad madrid mallorca manchester mansion mansions manx marburg maritime maritimo maryland marylhurst media medical
 medizinhistorisches meeres memorial mesaverde michigan midatlantic military mill miners mining minnesota missile missoula modern moma money
 monmouth monticello montreal moscow motorcycle muenchen muenster mulhouse muncie museet museumcenter museumvereniging music national
 nationalfirearms nationalheritage nativeamerican naturalhistory naturalhistorymuseum naturalsciences nature naturhistorisches
 natuurwetenschappen naumburg naval nebraska neues newhampshire newjersey newmexico newport newspaper newyork niepce norfolk north nrw
 nuernberg nuremberg nyc nyny oceanographic oceanographique omaha online ontario openair oregon oregontrail otago oxford pacific paderborn
 palace paleo palmsprings panama paris pasadena pharmacy philadelphia philadelphiaarea philately phoenix photography pilots pittsburgh
 planetarium plantation plants plaza portal portland portlligat posts-and-telecommunications preservation presidio press project public
 pubol quebec railroad railway research resistance riodejaneiro rochester rockart roma russia saintlouis salem salvadordali salzburg
 sandiego sanfrancisco santabarbara santacruz santafe saskatchewan satx savannahga schlesisches schoenbrunn schokoladen school schweiz
 science science-fiction scienceandhistory scienceandindustry sciencecenter sciencecenters sciencehistory sciences sciencesnaturelles
 scotland seaport settlement settlers shell sherbrooke sibenik silk ski skole society sologne soundandvision southcarolina southwest space
 spy square stadt stalbans starnberg state stateofdelaware station steam steiermark stjohn stockholm stpetersburg stuttgart suisse
 surgeonshall surrey svizzera sweden sydney tank tcm technology telekommunikation television texas textile theater time timekeeping topology
 torino touch town transport tree trolley trust trustee uhren ulm undersea university usa usantiques usarts uscountryestate usculture
 usdecorativearts usgarden ushistory ushuaia uslivinghistory utah uvic valley vantaa versailles viking village virginia virtual virtuel
 vlaanderen volkenkunde wales wallonie war washingtondc watch-and-clock watchandclock western westfalen whaling wildlife williamsburg
 windmill workshop york yorkshire yosemite youth zoological zoology иком ירושלים
mv: aero biz com coop edu gov info int mil museum name net org pro
mw: ac biz co com coop edu gov int museum net org
mx: blogspot com edu gob net nym org
my: blogspot com edu gov mil name net org
mz: ac adv co edu gov mil net org
na: ca cc co com dr in info mobi mx name or org pro school tv us ws
nc: asso nom
net: alwaysdata at-band-camp azure-mobile azurewebsites barsy blackbaudcdn blogdns boomla bounceme bplaced broke-it buyshouses casacam
 cdn77-ssl channelsdvr cloudaccess cloudapp cloudeity cloudfront cloudfunctions cloudycluster dattolocal ddns debian definima dnsalias
 dnsdojo dnsup does-it dontexist dsmynas dynalias dynathome dynu dynv6 eating-organic endofinternet familyds fastlylb feste-ip
 firewall-gateway flynnhosting from-az from-co from-la from-ny gb gets-it go-vip ham-radio-op hicam homeftp homeip homelinux homeunix hu in
 in-dsl in-the-band in-vpn iobb ipifony is-a-chef is-a-geek isa-geek jp kicks-ass kinghost knx-server memset moonscale mydatto mydissent
 myeffect myfritz mymediapc mypsx mysecuritycamera nhlfan no-ip now-dns office-on-the ownip pgafan podzone privatizehealthinsurance rackmaze
 redirectme ru schokokeks scrapper-site se selfip sells-it servebbs serveblog serveftp serveminecraft siteleaf square7 static-access sytes
 t3l3p0rt thruhere twmail uk uni5 vpndns webhop za
network: arvo azimuth co
nf: arts com firm info net other per rec store web
ng: col com edu gen gov i ltd mil mobi name net org sch
ni: ac biz co com edu gob in info int mil net nom org web
nl: blogspot cistron co demon hosting-cluster khplay virtueeldomein
no: aa aarborte aejrie afjord agdenes ah aknoluokta akrehamn al alaheadju alesund algard alstahaug alta alvdal amli amot andasuolo andebu
 andoy andøy ardal aremark arendal arna aseral asker askim askoy askvoll askøy asnes audnedaln aukra aure aurland aurskog-holand
 aurskog-høland austevoll austrheim averoy averøy badaddja bahcavuotna bahccavuotna baidar bajddar balat balestrand ballangen balsfjord
 bamble bardu barum batsfjord bearalvahki bearalváhki beardu beiarn berg bergen berlevag berlevåg bievat bievát bindal birkenes bjarkoy
 bjarkøy bjerkreim bjugn blogspot bodo bodø bokn bomlo bremanger bronnoy bronnoysund brumunddal bryne brønnøy brønnøysund bu budejju bygland
 bykle báhcavuotna báhccavuotna báidár bájddar bálát bådåddjå båtsfjord bærum bømlo cahcesuolo co davvenjarga davvenjárga davvesiida deatnu
 dep dielddanuorri divtasvuodna divttasvuotna donna dovre drammen drangedal drobak drøbak dyroy dyrøy dønna egersund eid eidfjord eidsberg
 eidskog eidsvoll eigersund elverum enebakk engerdal etne etnedal evenassi evenes evenášši evje-og-hornnes farsund fauske fedje fet fetsund
 fhs finnoy finnøy fitjar fjaler fjell fla flakstad flatanger flekkefjord flesberg flora floro florø flå fm folkebibl folldal forde forsand
 fosnes frana fredrikstad frei frogn froland frosta froya fræna frøya fuoisku fuossko fusa fylkesbibl fyresdal førde gaivuotna galsa gamvik
 gangaviika gaular gausdal giehtavuoatna gildeskal gildeskål giske gjemnes gjerdrum gjerstad gjesdal gjovik gjøvik gloppen gol gran grane
 granvin gratangen grimstad grong grue gulen guovdageaidnu gáivuotna gálsá gáŋgaviika ha habmer hadsel hagebostad halden halsa hamar hamaroy
 hammarfeasta hammerfest hapmir haram hareid harstad hasvik hattfjelldal haugesund hemne hemnes hemsedal herad hitra hjartdal hjelmeland hl
 hm hobol hobøl hof hokksund hol hole holmestrand holtalen holtålen honefoss hornindal horten hoyanger hoylandet hurdal hurum hvaler
 hyllestad hábmer hámmárfeasta hápmir hå hægebostad hønefoss høyanger høylandet ibestad idrett inderoy inderøy iveland ivgu jan-mayen
 jessheim jevnaker jolster jondal jorpeland jølster jørpeland kafjord karasjohka karasjok karlsoy karmoy karmøy kautokeino kirkenes klabu
 klepp klæbu kommune kongsberg kongsvinger kopervik kraanghke kragero kragerø kristiansand kristiansund krodsherad krokstadelva kråanghke
 krødsherad kvafjord kvalsund kvam kvanangen kvinesdal kvinnherad kviteseid kvitsoy kvitsøy kvæfjord kvænangen kárášjohka kåfjord
 laakesvuemie lahppi langevag langevåg lardal larvik lavagis lavangen leangaviika leaŋgaviika lebesby leikanger leirfjord leirvik leka
 leksvik lenvik lerdal lesja levanger lier lierne lillehammer lillesand lindas lindesnes lindås loabat loabát lodingen lom loppa lorenskog
 loten lund lunner luroy lurøy luster lyngdal lyngen láhppi lærdal lødingen lørenskog løten malatvuopmi malselv malvik mandal marker
 marnardal masfjorden masoy matta-varjjat meland meldal melhus meloy meløy meraker meråker midsund midtre-gauldal mil mjondalen mjøndalen
 mo-i-rana moareke modalen modum molde mosjoen mosjøen moskenes moss mosvik moåreke mr muosat muosát museum málatvuopmi mátta-várjjat
 målselv måsøy naamesjevuemie namdalseid namsos namsskogan nannestad naroy narviika narvik naustdal navuotna nedre-eiker nesna nesodden
 nesoddtangen nesseby nesset nissedal nittedal nl nord-aurdal nord-fron nord-odal norddal nordkapp nordre-land nordreisa nore-og-uvdal
 notodden notteroy nt návuotna nååmesjevuemie nærøy nøtterøy odda of oksnes ol omasvuotna oppdal oppegard oppegård orkanger orkdal orland
 orskog orsta osen oslo osoyro osteroy osterøy ostre-toten osøyro overhalla ovre-eiker oyer oygarden oystre-slidre porsanger porsangu
 porsgrunn porsáŋgu priv rade radoy radøy rahkkeravju raholt raisa rakkestad ralingen rana randaberg rauma rendalen rennebu rennesoy
 rennesøy rindal ringebu ringerike ringsaker risor rissa risør rl roan rodoy rollag romsa romskog roros rost royken royrvik ruovat rygge
 ráhkkerávju ráisa råde råholt rælingen rødøy rømskog røros røst røyken røyrvik salangen salat saltdal samnanger sandefjord sandnes
 sandnessjoen sandnessjøen sandoy sandøy sarpsborg sauda sauherad sel selbu selje seljord sf siellak sigdal siljan sirdal skanit skanland
 skaun skedsmo skedsmokorset ski skien skierva skiervá skiptvet skjak skjervoy skjervøy skjåk skodje skánit skånland slattum smola smøla
 snaase snasa snillfjord snoasa snåase snåsa sogndal sogne sokndal sola solund somna sondre-land songdalen sor-aurdal sor-fron sor-odal
 sor-varanger sorfold sorreisa sortland sorum spjelkavik spydeberg st stange stat stathelle stavanger stavern steigen steinkjer stjordal
 stjordalshalsen stjørdal stjørdalshalsen stokke stor-elvdal stord stordal storfjord strand stranda stryn sula suldal sund sunndal surnadal
 svalbard sveio svelvik sykkylven sálat sálát søgne sømna søndre-land sør-aurdal sør-fron sør-odal sør-varanger sørfold sørreisa sørum tana
 tananger time tingvoll tinn tjeldsund tjome tjøme tm tokke tolga tonsberg torsken tr trana tranby tranoy tranøy troandin trogstad tromsa
 tromso tromsø trondheim trysil træna trøgstad tvedestrand tydal tynset tysfjord tysnes tysvar tysvær tønsberg ullensaker ullensvang ulvik
 unjarga unjárga utsira va vaapste vadso vadsø vaga vagan vagsoy vaksdal valle vang vanylven vardo vardø varggat varoy vefsn vega vegarshei
 vegårshei vennesla verdal verran vestby vestnes vestre-slidre vestre-toten vestvagoy vestvågøy vevelstad vf vgs vik vikna vindafjord voagat
 volda voss vossevangen várggát vågan vågsøy vågå værøy ákŋoluokta álaheadju áltá åfjord åkrehamn ål ålesund ålgård åmli åmot årdal ås
 åseral åsnes øksnes ørland ørskog ørsta østre-toten øvre-eiker øyer øygarden øystre-slidre čáhcesuolo
np: *
nr: biz com edu gov info net org
nu: enterprisecloud merseine mine nom shacknet
nz: ac co cri geek gen govt health iwi kiwi maori mil māori net nym org parliament school
om: co com edu gov med museum net org pro
one: for homelink onred
online: barsy
org: accesscam ae barsy blogdns blogsite bmoattachments boldlygoingnowhere cable-modem camdvr certmgr cloudns collegefan couchpotatofries
 ddnss diskstation dnsalias dnsdojo doesntexist dontexist doomdns dsmynas duckdns dvrdns dynalias dyndns dynserv edugit endofinternet
 endoftheinternet eu familyds fedorainfracloud fedorapeople freeddns freedesktop from-me game-host gotdns hepforge hk hobby-site homedns
 homeftp homelinux homeunix hopto in-dsl in-vpn is-a-bruinsfan is-a-candidate is-a-celticsfan is-a-chef is-a-geek is-a-knight
 is-a-linux-user is-a-patsfan is-a-soxfan is-found is-lost is-saved is-very-bad is-very-evil is-very-good is-very-nice is-very-sweet
 isa-geek js kicks-ass mayfirst misconfused mlbfan mozilla-iot my-firewall myfirewall myftp mysecuritycamera mywire nflfan no-ip now-dns
 pimienta podzone poivron potager read-books readmyblog selfip sellsyourhome servebbs serveftp servegame spdns stuff-4-sale sweetpepper tunk
 tuxfamily twmail ufcfan uklugs us webhop webredirect wmflabs za zapto
ovh: nerdpol
pa: abo ac com edu gob ing med net nom org sld
page: prvcy
party: ybo
pe: blogspot com edu gob mil net nom nym org
pf: com edu org
pg: *
ph: com edu gov i mil net ngo org
pictures: 1337
pk: biz com edu fam gob gok gon gop gos gov info net org web
pl: agro aid art atm augustow auto babia-gora bedzin beep beskidy bialowieza bialystok bielawa bieszczady biz boleslawiec bydgoszcz bytom
 cieszyn co com czeladz czest dlugoleka edu elblag elk gda gdansk gdynia gliwice glogow gmina gniezno gorlice gov grajewo gsm ilawa info
 jaworzno jelenia-gora jgora kalisz karpacz kartuzy kaszuby katowice kazimierz-dolny kepno ketrzyn klodzko kobierzyce kolobrzeg konin
 konskowola krakow krasnik kutno lapy lebork leczna legnica lezajsk limanowa lomza lowicz lubartow lubin lublin lukow mail malbork
 malopolska mazowsze mazury med media miasta mielec mielno mil mragowo naklo net nieruchomosci nom nowaruda nysa olawa olecko olkusz olsztyn
 opoczno opole org ostroda ostroleka ostrowiec ostrowwlkp pc pila pisz podhale podlasie polkowice pomorskie pomorze poniatowa powiat poznan
 priv prochowice pruszkow przeworsk pulawy radom rawa-maz realestate rel rybnik rzeszow sanok sejny sex shop sklep skoczow slask slupsk
 sopot sos sosnowiec stalowa-wola starachowice stargard suwalki swidnica swidnik swiebodzin swinoujscie szczecin szczytno szkola targi
 tarnobrzeg tgory tm tourism travel turek turystyka tychy ustka walbrzych warmia warszawa waw wegrow wielun wlocl wloclawek wodzislaw
 wolomin wroc wroclaw zachpomor zagan zakopane zarow zgora zgorzelec
place: co
pm: own
pn: co edu gov net org
pr: ac biz com edu est gov info isla name net org pro prof
pro: aaa aca acct avocat bar barsy cloudns cpa eng jur law med recht
ps: com edu gov net org plo sec
pt: blogspot com edu gov int net nome nym org publ
pub: barsy
pw: belau cloudns co ed go ne nom or x443
py: com coop edu gov mil net org
qa: blogspot com edu gov mil name net nom org sch
re: asso blogspot com nom
review: ybo
rip: clan
ro: arts blogspot com firm info nom nt nym org rec shop store tm www
rocks: lima-city myddns webspace
rs: ac blogspot co edu gov in nom org ox ua
ru: ac adygeya bashkiria bir blogspot cbg com dagestan edu gov grozny int kalmykia kustanai marine mil mordovia msk myjino mytis nalchik net
 nov org pp pyatigorsk ras spb test vladikavkaz vladimir
run: development ravendb repl
rw: ac co coop gov mil net org
sa: com edu gov med net org pub sch
sale: for
sb: com edu gov net org
sc: com edu gov net org
science: ybo
sd: com edu gov info med net org tv
se: a ac b bd blogspot brand c com conf d e f fh fhsk fhv g h i k komforb kommunalforbund komvux l lanbib m n naturbruksgymn o org p parti
 pp press r s t tm u w x y z
services: loginline
sg: blogspot com edu gov net org per
sh: com gov hashbang mil net now org wedeploy
shop: barsy
si: blogspot nom
site: barsy byen cloudera cyon loginline
sk: blogspot nym
sl: com edu gov net org
sn: art blogspot com edu gouv org perso univ
so: com net org sch
space: linkitools uber xs4all
st: co com consulado edu embaixada gov mil net noho nom org principe saotome store
su: abkhazia adygeya aktyubinsk arkhangelsk armenia ashgabad azerbaijan balashov bashkiria bryansk bukhara chimkent dagestan east-kazakhstan
 exnet georgia grozny ivanovo jambyl kalmykia kaluga karacol karaganda karelia khakassia krasnodar kurgan kustanai lenug mangyshlak mordovia
 msk murmansk nalchik navoi north-kazakhstan nov nym obninsk penza pokrovsk sochi spb tashkent termez togliatti troitsk tselinograd tula
 tuva vladikavkaz vladimir vologda
support: barsy
sv: com edu gob org red
sx: gov nym
sy: com edu gov mil net org
systems: knightpoint
sz: ac co org
td: blogspot
technology: co
th: ac co go in mi net online or shop
tj: ac biz co com edu go gov int mil name net nic nom org test web
tl: gov
tm: co com edu gov mil net nom org
tn: agrinet com defense edunet ens fin gov ind info intl mincom nat net org perso rnrt rns rnu tourism turen
to: com edu gov mil net org vpnplus
top: now-dns ntdll
tr: av bbs bel biz com dr edu gen gov info k12 kep mil name nc net org pol tel tsk tv web
trade: ybo
tt: aero biz co com coop edu gov info int jobs mobi museum name net org pro travel
tv: better-than dyndns on-the-web worse-than
tw: blogspot club com ebiz edu game gov idv mil net nym org url 商業 組織 網路
tz: ac co go hotel info me mil mobi ne or sc tv
ua: biz cc cherkassy cherkasy chernigov chernihiv chernivtsi chernovtsy ck cn co com cr crimea cv dn dnepropetrovsk dnipropetrovsk dominic
 donetsk dp edu gov if in inf ivano-frankivsk kh kharkiv kharkov kherson khmelnitskiy khmelnytskyi kiev kirovograd km kr krym ks kv kyiv lg
 lt ltd lugansk lutsk lv lviv mk mykolaiv net nikolaev od odesa odessa org pl poltava pp rivne rovno rv sb sebastopol sevastopol sm sumy te
 ternopil uz uzhgorod vinnica vinnytsia vn volyn yalta zaporizhzhe zaporizhzhia zhitomir zhytomyr zp zt
ug: ac blogspot co com go ne nom or org sc
uk: ac barsy co gov ltd me net nhs org plc police
us: ak al ar as az ca cloudns co ct dc de dni drud fed fl freeddns ga golffan gu hi ia id il in is-by isa kids ks ky la land-4-sale ma md me
 mi mn mo ms mt nc nd ne nh nj nm noip nsn nv ny oh ok or pa pointto pr ri sc sd stuff-4-sale tn tx ut va vi vt wa wi wv wy
uy: com edu gub mil net nom org
uz: co com net org
vc: com edu gov mil net nom org
ve: arts co com e12 edu firm gob gov info int mil net org rec store tec web
vg: nom
vi: co com k12 net org
vn: ac biz blogspot com edu gov health info int name net org pro
vu: com edu net org
work: of to
ws: cloud66 com dyndns edu gov mypets net org
xyz: blogsite crafting fhapp zapto
ye: *
za: ac agric alt co edu gov grondar law mil net ngo nis nom org school tm web
zm: ac biz co com edu gov info mil net org sch
zone: cloud66 lima
zw: ac co gov mil org
срб: ак обр од орг пр упр
ไทย: ทหาร ธุรกิจ รัฐบาล ศึกษา องค์กร เน็ต
香港: 個人 公司 政府 教育 組織 網絡
`;
